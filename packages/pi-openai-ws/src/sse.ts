import { record } from "./request.ts";
import type { WireEvent } from "./socket.ts";

// Normalize the gateway's terminal alias before the SDK parses it. Keep the
// original event for Pi's read-only provider observer.
export class ResponsesSse {
  private done?: WireEvent;

  original(event: unknown) {
    return this.done && record(event) && event.type === "response.completed"
      ? this.done
      : event;
  }

  private encode(event: WireEvent) {
    if (event.type === "response.done") {
      this.done = event;
      return JSON.stringify({ ...event, type: "response.completed" });
    }
    return JSON.stringify(event);
  }

  fromSocket(first: WireEvent, frames: AsyncGenerator<WireEvent, void>) {
    let initial: WireEvent | undefined = first;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          const event = initial ?? (await frames.next()).value;
          initial = undefined;
          if (!event) return controller.close();
          // The SDK intercepts nested error objects before Pi can notify observers.
          // Keep the original in Recovery for the provider callback.
          const data = event.type === "error" ? { type: "error" } : event;
          controller.enqueue(Buffer.from(`data: ${this.encode(data)}\n\n`));
        },
        async cancel() {
          await frames.return();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(stream, {
      headers: { "content-type": "text/event-stream" },
    });
  }

  // HTTP fallback can carry the same alias. Buffer only one SSE record across
  // chunk boundaries and leave ordinary records, comments and [DONE] to the SDK.
  fromHttp(response: Response) {
    if (!response.body) return response;
    let pending = "";
    const normalize = (frame: string) => {
      if (!frame.includes("response.done")) return frame;
      const data = frame
        .split(/\r\n|\r|\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5))
        .join("\n");
      if (!data.includes("response.done")) return frame;
      const event: unknown = JSON.parse(data);
      if (!record(event) || event.type !== "response.done") return frame;
      return "data: " + this.encode({ ...event, type: event.type });
    };
    const body = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
      new TransformStream<string, Uint8Array>({
        transform(chunk, controller) {
          const frames = (pending + chunk).split(/\r\n\r\n|\n\n|\r\r/);
          pending = frames.pop() ?? "";
          for (const frame of frames)
            controller.enqueue(Buffer.from(normalize(frame) + "\n\n"));
        },
        flush(controller) {
          if (pending) controller.enqueue(Buffer.from(normalize(pending)));
        },
      }),
    );
    return new Response(body, response);
  }
}
