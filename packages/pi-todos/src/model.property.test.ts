import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { applyOperations, EMPTY_STATE, type TaskState, validateGraph } from "./model.js";
import { parseWrite, TASK_STATUSES, TaskError, type TaskOperation, type TaskPatch } from "./schema.js";

function mulberry32(seed: number): () => number {
	return () => {
		seed |= 0;
		seed = (seed + 0x6d2b79f5) | 0;
		let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

describe("seeded task transition properties", () => {
	it.each([0x12345678, 0xdeadbeef, 0xc0ffee])("preserves invariants across evolving batches (seed %i)", (seed) => {
		const random = mulberry32(seed);
		const integer = (limit: number) => Math.floor(random() * limit);
		const pick = <T>(values: readonly T[]): T => values[integer(values.length)];
		const refs = ["a", "b", "c", "d"];
		const batchCount = 400;
		let state: TaskState = structuredClone(EMPTY_STATE);
		let accepted = 0;
		let succeeded = 0;
		let rejected = 0;
		let unchanged = 0;

		for (let iteration = 0; iteration < batchCount; iteration++) {
			const ids = state.tasks.map((task) => task.id);
			const safe = random() < 0.65;
			const target = () =>
				safe && ids.length > 0 ? pick(ids) : pick([...ids, ...refs, "999999", "missing", "!invalid"]);
			const dependencies = () => Array.from(new Set(Array.from({ length: integer(4) }, () => target())));
			const batch = Array.from({ length: 1 + integer(8) }, (_, index) => {
				const action = ids.length === 0 && safe ? 0 : integer(3);
				if (action === 0) {
					return {
						action: "create",
						...(!safe && random() < 0.7 && { ref: pick(refs) }),
						task: {
							subject: `Task ${iteration}/${index}`,
							description: "Generated task",
							status: pick(TASK_STATUSES),
							dependsOn: safe ? [] : dependencies(),
						},
					};
				}
				if (action === 2) return { action: "delete", id: target() };
				const set: TaskPatch = {};
				if (random() < 0.5) set.status = pick(TASK_STATUSES);
				if (random() < 0.5) set.progress = pick([null, "Working", "Verified"]);
				if (random() < 0.5) set.dependsOn = safe ? [] : dependencies();
				return { action: "update", id: target(), set };
			});
			const message = `seed=${seed} iteration=${iteration} batch=${JSON.stringify(batch)} state=${JSON.stringify(state)}`;
			let operations: TaskOperation[];
			try {
				operations = parseWrite({ operations: batch }).operations;
			} catch (error) {
				expect(error, message).toBeInstanceOf(TaskError);
				continue;
			}
			accepted++;
			const before = structuredClone(state);
			const run = () => {
				try {
					return { ok: true as const, value: applyOperations(state, operations) };
				} catch (error) {
					expect(error, message).toBeInstanceOf(TaskError);
					return { ok: false as const, error };
				}
			};
			const first = run();
			expect(state, message).toEqual(before);
			const second = run();
			expect(state, message).toEqual(before);
			expect(second, message).toEqual(first);
			if (!first.ok) {
				rejected++;
				continue;
			}
			succeeded++;
			const { state: next, result } = first.value;
			expect(() => validateGraph(next), message).not.toThrow();
			const nextIds = next.tasks.map((task) => task.id);
			expect(new Set(nextIds).size, message).toBe(nextIds.length);
			for (const [index, task] of next.tasks.entries()) {
				expect(task.id, message).toMatch(/^[1-9][0-9]*$/);
				expect(Number(task.id), message).toBeGreaterThan(index === 0 ? 0 : Number(nextIds[index - 1]));
				for (const dependency of task.dependsOn) {
					expect(dependency, message).toMatch(/^[1-9][0-9]*$/);
					expect(nextIds, message).toContain(dependency);
					expect(dependency, message).not.toBe(task.id);
				}
			}
			expect(next.highWaterMark, message).toBeGreaterThanOrEqual(Math.max(0, ...nextIds.map(Number)));
			expect(next.highWaterMark, message).toBeGreaterThanOrEqual(before.highWaterMark);
			expect(result.outcomes, message).toHaveLength(operations.length);
			for (const [index, operation] of operations.entries()) {
				if (operation.action === "create") {
					expect(result.outcomes[index].action, message).toBe("create");
					expect(result.outcomes[index].ref, message).toBe(operation.ref);
				}
			}
			expect(result.changed, message).toBe(!isDeepStrictEqual(next, before));
			if (!result.changed) unchanged++;
			state = next;
		}
		const coverage = `seed=${seed} batches=${batchCount} accepted=${accepted} succeeded=${succeeded} rejected=${rejected} unchanged=${unchanged}`;
		expect(accepted / batchCount, coverage).toBeGreaterThan(0.5);
		expect(succeeded, coverage).toBeGreaterThan(50);
		expect(rejected, coverage).toBeGreaterThan(0);
		expect(unchanged, coverage).toBeGreaterThan(0);
	});
});
