import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codeFileTarget, type FileContext, rewriteFileLinks, toFileUrl } from "../src/links.ts";
import { driveMounts } from "../src/wsl.ts";

const mounts = driveMounts(String.raw`C:\134 /mnt/c 9p rw 0 0
E:\134 /work\040tree drvfs rw 0 0
D:\134 /mnt/c/nested 9p rw 0 0
drivers /usr/lib/wsl/drivers 9p ro 0 0
/dev/sda / ext4 rw 0 0`);
const files: FileContext = {
  cwd: "/work tree/demo",
  home: "/home/me",
  wsl: { distro: "Ubuntu-20.04", mounts },
};

describe("WSL in Windows Terminal", () => {
  it("resolves real mount boundaries, including spaces, nested mounts and drive roots", () => {
    assert.equal(toFileUrl("src/a.ts:42", files), "file:///E:/demo/src/a.ts");
    assert.equal(toFileUrl("/mnt/c", files), "file:///C:/");
    assert.equal(toFileUrl("C:\\", files), "file:///C:/");
    assert.equal(toFileUrl("/mnt/c/nested/a.md", files), "file:///D:/a.md");
    assert.equal(
      toFileUrl("/mnt/cache/a.md", files),
      "file://wsl.localhost/Ubuntu-20.04/mnt/cache/a.md",
    );
    assert.equal(toFileUrl("/mnt/z/a.md", files), "file://wsl.localhost/Ubuntu-20.04/mnt/z/a.md");
  });

  it("keeps Linux metadata lookups separate from Windows click targets", () => {
    for (const code of ["./a.ts:7", ".\\a.ts:7", "E:/demo/a.ts", "E:\\demo\\a.ts"]) {
      assert.deepEqual(codeFileTarget(code, files), {
        localPath: "/work tree/demo/a.ts",
        href: "file:///E:/demo/a.ts",
      });
    }
    assert.equal(codeFileTarget("Z:/absent.ts", files)?.localPath, undefined);
    assert.deepEqual(codeFileTarget("~/报告 (1)#.md", files), {
      localPath: "/home/me/报告 (1)#.md",
      href: "file://wsl.localhost/Ubuntu-20.04/home/me/%E6%8A%A5%E5%91%8A%20(1)%23.md",
    });
  });

  it("maps Linux file URLs once and preserves already usable links", () => {
    const convert = (md: string) => rewriteFileLinks(md, (href) => toFileUrl(href, files));
    const result = convert("[a](file:///mnt/c/a%20b.md) [b](file://localhost/etc/hosts)");
    assert.equal(
      result,
      "[a](<file:///C:/a%20b.md>) [b](<file://wsl.localhost/Ubuntu-20.04/etc/hosts>)",
    );
    assert.equal(convert(result), result);
    for (const url of [
      "file:///E:/demo/a.md",
      "file://server/share/a.md",
      "file:///mnt/c/a%2Fb",
      "https://pi.dev",
    ]) {
      assert.equal(toFileUrl(url, files), undefined);
    }
  });

  it("leaves native Linux rendering alone without a Windows terminal", () => {
    const native = { cwd: files.cwd, home: files.home };
    assert.equal(toFileUrl("/mnt/c/a.md", native), "file:///mnt/c/a.md");
    assert.equal(toFileUrl("file:///home/me/a.md", native), undefined);
  });
});
