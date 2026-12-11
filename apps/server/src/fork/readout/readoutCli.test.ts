// oxlint-disable effecttsgo/node-builtin-import -- exercises the CLI fast path, which is plain Node.
import * as NodeStream from "node:stream";

import type { ReadoutUpdate } from "@lathe/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createReadoutPublisher,
  parseReadoutRunArgs,
  parseReadoutSetArgs,
  runReadoutCli,
} from "./readoutCli.ts";

const sink = () => {
  let text = "";
  const stream = new NodeStream.Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  return { stream, text: () => text };
};

const fakeServer = (status = 200, error?: string) => {
  const posted: Array<{ url: string; auth: string | null; update: ReadoutUpdate }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    posted.push({
      url: String(url),
      auth: headers.get("authorization"),
      update: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(error === undefined ? { readouts: [] } : { error }), {
      status,
    });
  }) as unknown as typeof fetch;
  return { posted, fetchImpl };
};

const FEED_ENV = {
  LATHE_READOUT_URL: "http://127.0.0.1:1/api/readouts",
  LATHE_READOUT_TOKEN: "feed-token",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("parseReadoutSetArgs", () => {
  it("builds an update from flags", () => {
    expect(
      parseReadoutSetArgs([
        "migrate",
        "--title",
        "Migration",
        "--value=3",
        "--max",
        "12",
        "--unit",
        "tables",
        "--stat",
        "rows=1200",
        "--stat",
        "errors=2:error",
        "--spark-push",
        "4.5",
      ]),
    ).toEqual({
      id: "migrate",
      title: "Migration",
      progress: { value: 3, max: 12, unit: "tables" },
      stats: [
        { label: "rows", value: 1200 },
        { label: "errors", value: 2, tone: "error" },
      ],
      sparkPush: [4.5],
    });
    expect(parseReadoutSetArgs(["build", "--state", "done"])).toEqual({
      id: "build",
      state: "done",
    });
  });

  it("explains arguments it cannot use", () => {
    expect(parseReadoutSetArgs([])).toContain("Name the readout");
    expect(parseReadoutSetArgs(["x", "--value", "lots"])).toContain("--value takes a number");
    expect(parseReadoutSetArgs(["x", "--max", "4"])).toContain("pass --value");
    expect(parseReadoutSetArgs(["x", "--stat", "rows"])).toContain("label=value");
    expect(parseReadoutSetArgs(["x", "--stat", "rows=1:loud"])).toContain("tone");
  });
});

describe("parseReadoutRunArgs", () => {
  it("names the readout after the command unless told otherwise", () => {
    expect(parseReadoutRunArgs(["--", "vp", "test", "run", "--reporter=dot"])).toEqual({
      id: "vp-test",
      title: "vp test run --reporter=dot",
      command: ["vp", "test", "run", "--reporter=dot"],
    });
    expect(parseReadoutRunArgs(["--id=suite", "--title", "Server tests", "go", "test"])).toEqual({
      id: "suite",
      title: "Server tests",
      command: ["go", "test"],
    });
    expect(parseReadoutRunArgs(["/usr/bin/make"])).toMatchObject({ id: "make" });
    expect(parseReadoutRunArgs(["--id"])).toContain("takes a value");
    expect(parseReadoutRunArgs(["--"])).toContain("Name the command");
  });
});

describe("createReadoutPublisher", () => {
  it("sends the first update at once, then the latest at most every 250 ms", async () => {
    vi.useFakeTimers();
    const sent: Array<number | undefined> = [];
    const publisher = createReadoutPublisher(
      async (update) => {
        sent.push(update.progress?.value);
        return undefined;
      },
      () => undefined,
    );
    const at = (value: number): ReadoutUpdate => ({ id: "x", progress: { value } });
    publisher.schedule(at(1));
    publisher.schedule(at(2));
    publisher.schedule(at(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([1]);
    await vi.advanceTimersByTimeAsync(250);
    expect(sent).toEqual([1, 3]);
    await publisher.finish(at(4));
    expect(sent).toEqual([1, 3, 4]);
  });

  it("stops after a refused update and reports it once", async () => {
    const errors: Array<string> = [];
    let calls = 0;
    const publisher = createReadoutPublisher(
      async () => {
        calls += 1;
        return "A thread shows at most 8 running readouts.";
      },
      (message) => errors.push(message),
    );
    await publisher.finish({ id: "x" });
    await publisher.finish({ id: "x", state: "done" });
    expect(calls).toBe(1);
    expect(errors).toEqual(["A thread shows at most 8 running readouts."]);
  });
});

describe("runReadoutCli", () => {
  const node = (script: string) => [
    "run",
    "--title",
    "Tests",
    "--",
    process.execPath,
    "-e",
    script,
  ];

  it("passes output through, reports progress, and settles with the exit code", async () => {
    const { posted, fetchImpl } = fakeServer();
    const stdout = sink();
    const stderr = sink();
    const code = await runReadoutCli(
      node(
        [
          "console.log(' ✓ src/a.test.ts (4 tests) 12ms');",
          "console.error('warn: slow');",
          "console.log(' ❯ src/b.test.ts (2 tests | 1 failed) 40ms');",
          "process.exit(3);",
        ].join(""),
      ),
      {
        env: { ...process.env, ...FEED_ENV },
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetch: fetchImpl,
      },
    );
    expect(code).toBe(3);
    expect(stdout.text()).toContain("src/a.test.ts");
    expect(stderr.text()).toBe("warn: slow\n");
    expect(posted[0]).toMatchObject({
      url: "http://127.0.0.1:1/api/readouts?kind=command",
      auth: "Bearer feed-token",
      update: { id: "node", title: "Tests", state: "running" },
    });
    expect(posted.at(-1)?.update).toMatchObject({
      state: "failed",
      progress: { value: 2, unit: "files" },
      stats: [
        { label: "passed", value: 5 },
        { label: "failed", value: 1, tone: "error" },
      ],
    });
  });

  it("reads a step count from any command's output", async () => {
    const { posted, fetchImpl } = fakeServer();
    const code = await runReadoutCli(
      node(
        ["[1/4] compile a", "[2/4] compile b", "[3/4] compile c"]
          .map((line) => `console.log(${JSON.stringify(line)});`)
          .join(""),
      ),
      {
        env: { ...process.env, ...FEED_ENV },
        stdout: sink().stream,
        stderr: sink().stream,
        fetch: fetchImpl,
      },
    );
    expect(code).toBe(0);
    expect(posted.at(-1)?.update).toMatchObject({
      state: "done",
      progress: { value: 3, max: 4 },
      detail: "[3/4] compile c",
    });
  });

  it("only runs the command outside a Lathe agent", async () => {
    const { posted, fetchImpl } = fakeServer();
    const stdout = sink();
    const code = await runReadoutCli(node("console.log('hi')"), {
      env: { PATH: process.env.PATH },
      stdout: stdout.stream,
      stderr: sink().stream,
      fetch: fetchImpl,
    });
    expect(code).toBe(0);
    expect(stdout.text()).toBe("hi\n");
    expect(posted).toEqual([]);
  });

  it("keeps the command's exit code when the server refuses the readout", async () => {
    const { fetchImpl } = fakeServer(409, "A thread shows at most 8 running readouts.");
    const stderr = sink();
    const code = await runReadoutCli(node("process.exit(0)"), {
      env: { ...process.env, ...FEED_ENV },
      stdout: sink().stream,
      stderr: stderr.stream,
      fetch: fetchImpl,
    });
    expect(code).toBe(0);
    expect(stderr.text()).toContain("at most 8 running readouts");
  });

  it("prints usage for --help instead of running it as the command", async () => {
    for (const args of [
      ["run", "--help"],
      ["run", "-h"],
      ["run", "--title", "Tests", "--help"],
      ["set", "--help"],
      ["set", "build", "-h"],
    ]) {
      const { posted, fetchImpl } = fakeServer();
      const stdout = sink();
      const stderr = sink();
      const code = await runReadoutCli(args, {
        env: FEED_ENV,
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetch: fetchImpl,
      });
      expect({ args, code, stderr: stderr.text() }).toEqual({ args, code: 0, stderr: "" });
      expect(stdout.text()).toContain("lathe readout run [--id ID]");
      expect(posted).toEqual([]);
    }
  });

  it("leaves a command's own -h to the command", async () => {
    const stdout = sink();
    const code = await runReadoutCli(
      ["run", process.execPath, "-e", "console.log(process.argv.at(-1))", "--", "-h"],
      { env: { PATH: process.env.PATH }, stdout: stdout.stream, stderr: sink().stream },
    );
    expect(code).toBe(0);
    expect(stdout.text()).toBe("-h\n");
  });

  it("sets one readout and says why when the server refuses it", async () => {
    const ok = fakeServer();
    expect(
      await runReadoutCli(["set", "build", "--value", "2", "--max", "5"], {
        env: FEED_ENV,
        stdout: sink().stream,
        stderr: sink().stream,
        fetch: ok.fetchImpl,
      }),
    ).toBe(0);
    expect(ok.posted[0]?.update).toEqual({ id: "build", progress: { value: 2, max: 5 } });
    expect(ok.posted[0]?.url).toBe(FEED_ENV.LATHE_READOUT_URL);

    const refused = fakeServer(400, "line 1: Expected a readout id");
    const stderr = sink();
    expect(
      await runReadoutCli(["set", "build", "--state", "done"], {
        env: FEED_ENV,
        stdout: sink().stream,
        stderr: stderr.stream,
        fetch: refused.fetchImpl,
      }),
    ).toBe(1);
    expect(stderr.text()).toContain("Expected a readout id");
  });
});
