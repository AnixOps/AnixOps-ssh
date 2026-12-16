import { describe, expect, it } from "vitest";
import {
  addressOf,
  smartActions,
  smartTokenAt,
  smartTokenAtCell,
  type BufferLike,
  type SmartKind,
} from "./smartSelection";

/** The token at the first occurrence of `probe` inside `line`. */
function at(line: string, probe: string) {
  const index = line.indexOf(probe);
  expect(index).toBeGreaterThanOrEqual(0);
  return smartTokenAt(line, index);
}

describe("smart selection rules", () => {
  const positives: [string, string, SmartKind, string][] = [
    ["see https://example.com/a/b?x=1#top for details", "example", "url", "https://example.com/a/b?x=1#top"],
    ["visit https://example.com/path.", "path", "url", "https://example.com/path"],
    ["(https://en.wikipedia.org/wiki/Foo_(bar))", "wiki", "url", "https://en.wikipedia.org/wiki/Foo_(bar)"],
    ["sftp://user@host:2222/home/me", "home", "url", "sftp://user@host:2222/home/me"],
    ["mail root@example.com now", "root", "email", "root@example.com"],
    ["id 123e4567-e89b-12d3-a456-426614174000 ok", "e89b", "uuid", "123e4567-e89b-12d3-a456-426614174000"],
    ["peer 192.168.1.10 up", "168", "ipv4", "192.168.1.10"],
    ["listen 10.0.0.1:8080 now", "8080", "ipv4", "10.0.0.1:8080"],
    ["addr fe80::1ff:fe23:4567:890a here", "fe80", "ipv6", "fe80::1ff:fe23:4567:890a"],
    ["bind [::1]:22 ok", "::1", "ipv6", "[::1]:22"],
    ["full 2001:0db8:85a3:0000:0000:8a2e:0370:7334 end", "2001", "ipv6", "2001:0db8:85a3:0000:0000:8a2e:0370:7334"],
    ["connect db.example.com:5432 ok", "example", "hostport", "db.example.com:5432"],
    ["curl localhost:3000/", "localhost", "hostport", "localhost:3000"],
    ["commit 3f2a9c1d4e done", "3f2a", "hash", "3f2a9c1d4e"],
    ["full 0123456789abcdef0123456789abcdef01234567 x", "0123", "hash", "0123456789abcdef0123456789abcdef01234567"],
    ["cat /etc/nginx/nginx.conf now", "nginx", "path", "/etc/nginx/nginx.conf"],
    ["cd ~/projects/app, then", "projects", "path", "~/projects/app"],
    ["at ./src/main.rs.", "main", "path", "./src/main.rs"],
    ['say "hello big world" ok', "big", "quoted", "hello big world"],
    ["say 'a b c' ok", "b c", "quoted", "a b c"],
  ];
  it.each(positives)("%s", (line, probe, kind, text) => {
    const token = at(line, probe);
    expect(token?.kind).toBe(kind);
    expect(token?.text).toBe(text);
  });

  const negatives: [string, string][] = [
    ["time 12:30:45 today", "30"],
    ["error at main.rs:42 here", "main"],
    ["Error:5 happened", "Error"],
    ["version 1.2.3.4.5 build", "1.2"],
    ["999.1.1.1 is not an address", "999"],
    ["a plain sentence", "plain"],
    ["it's not a quote, it's fine", "not"],
    ["12345678 is a number", "1234"],
    ["deadbeef cafe", "dead"],
    ["a / b", "/"],
  ];
  it.each(negatives)("no token: %s", (line, probe) => {
    expect(at(line, probe)).toBeNull();
  });

  it("cuts an out-of-range port off an address", () => {
    expect(at("10.0.0.1:99999", "10")?.text).toBe("10.0.0.1");
  });

  it("follows rule order: a URL beats the path and host inside it, a UUID beats a hash", () => {
    expect(at("https://example.com:8443/etc/hosts", "etc")?.kind).toBe("url");
    expect(at("x 123e4567-e89b-12d3-a456-426614174000", "123e4567")?.kind).toBe("uuid");
    // A path inside quotes is the path, not the quoted string.
    expect(at('open "/var/log/syslog" now', "log")?.kind).toBe("path");
    // A URL inside quotes is the URL.
    expect(at('"https://a.example/x"', "a.example")?.text).toBe("https://a.example/x");
    // user@host with a port stays an email only where it looks like one.
    expect(at("a@b.example:22", "a@")?.kind).toBe("email");
  });

  it("lets CJK text and full-width punctuation end a token", () => {
    expect(at("配置文件位于/etc/hosts中", "etc")?.text).toBe("/etc/hosts");
    expect(at("地址是192.168.0.5，请检查", "168")?.text).toBe("192.168.0.5");
    expect(at("访问https://example.com/路径。", "example")?.text).toBe("https://example.com/");
    expect(at("联系 me@example.com，谢谢", "me@")?.text).toBe("me@example.com");
    expect(at("提交 3f2a9c1d 修复", "3f2a")?.text).toBe("3f2a9c1d");
    expect(at("他说“你好”并 'a b' 走了", "a b")?.kind).toBe("quoted");
  });

  it("returns nothing for an index outside the line or an over-long line", () => {
    expect(smartTokenAt("/etc/hosts", -1)).toBeNull();
    expect(smartTokenAt("/etc/hosts", 99)).toBeNull();
    expect(smartTokenAt("/".repeat(5000), 10)).toBeNull();
  });

  it("offers actions by kind", () => {
    expect(smartActions(at("/etc/hosts", "etc")!)).toEqual(["open-in-files", "copy"]);
    expect(smartActions(at("https://a.io/x", "a.io")!)).toEqual(["open-url", "copy"]);
    expect(smartActions(at("ssh://host/x", "host")!)).toEqual(["copy"]);
    expect(smartActions(at("10.1.2.3", "10")!)).toEqual(["quick-connect", "copy"]);
    expect(smartActions(at("3f2a9c1d", "3f")!)).toEqual(["copy"]);
  });

  it("splits an address into host and port", () => {
    expect(addressOf(at("10.0.0.1:8080", "10")!)).toEqual({ host: "10.0.0.1", port: 8080 });
    expect(addressOf(at("db.example.com:5432", "db")!)).toEqual({ host: "db.example.com", port: 5432 });
    expect(addressOf(at("[::1]:22", "::")!)).toEqual({ host: "::1", port: 22 });
    expect(addressOf(at("fe80::1ff:fe23:4567:890a", "fe80")!)).toEqual({ host: "fe80::1ff:fe23:4567:890a" });
    expect(addressOf(at("/etc/hosts", "etc")!)).toBeNull();
  });
});

/** A buffer of rows of text; wide characters take two cells, the second one empty with width 0. */
function bufferOf(rows: { text: string; wrapped?: boolean }[], cols: number): BufferLike {
  const lines = rows.map(({ text, wrapped }) => {
    const cells: { chars: string; width: number }[] = [];
    for (const char of text) {
      const wide = /[　-鿿＀-￯]/.test(char);
      cells.push({ chars: char, width: wide ? 2 : 1 });
      if (wide) cells.push({ chars: "", width: 0 });
    }
    while (cells.length < cols) cells.push({ chars: "", width: 1 });
    return {
      isWrapped: wrapped ?? false,
      getCell: (x: number) => (x < cols ? { getChars: () => cells[x].chars, getWidth: () => cells[x].width } : undefined),
    };
  });
  return { length: lines.length, getLine: (y) => lines[y] };
}

describe("smart selection on terminal cells", () => {
  it("maps a click after wide characters to the right token and selection", () => {
    // 路径 takes cells 0-3, the path starts at cell 4.
    const buffer = bufferOf([{ text: "路径/etc/hosts中" }], 30);
    const hit = smartTokenAtCell(buffer, 7, 0, 30);
    expect(hit?.token.text).toBe("/etc/hosts");
    expect(hit?.selection).toEqual({ col: 4, row: 0, length: 10 });
  });

  it("a click on the second half of a wide character belongs to that character", () => {
    const buffer = bufferOf([{ text: "你好 3f2a9c1d" }], 30);
    expect(smartTokenAtCell(buffer, 1, 0, 30)).toBeNull();
    expect(smartTokenAtCell(buffer, 7, 0, 30)?.token.text).toBe("3f2a9c1d");
  });

  it("selects a token that wraps onto the next row", () => {
    const buffer = bufferOf([{ text: "cat /usr/local/share/do" }, { text: "c/readme.txt", wrapped: true }], 23);
    const hit = smartTokenAtCell(buffer, 3, 1, 23);
    expect(hit?.token.text).toBe("/usr/local/share/doc/readme.txt");
    expect(hit?.selection).toEqual({ col: 4, row: 0, length: 31 });
  });

  it("finds nothing on blank space past the text", () => {
    expect(smartTokenAtCell(bufferOf([{ text: "ls" }], 20), 10, 0, 20)).toBeNull();
  });
});
