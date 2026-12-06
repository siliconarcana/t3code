import type { Readout } from "@lathe/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyReadoutUpdate,
  arrangeReadouts,
  nextReadoutPace,
  readoutEta,
  readoutSummary,
} from "./readout.ts";

const T0 = "2026-12-04T12:00:00.000Z";
const T1 = "2026-12-04T12:00:01.000Z";
const T2 = "2026-12-04T12:00:02.000Z";

describe("applyReadoutUpdate", () => {
  it("creates a running readout titled by its id when nothing is given", () => {
    expect(applyReadoutUpdate(undefined, { id: "tests" }, T0)).toEqual({
      id: "tests",
      title: "tests",
      state: "running",
      startedAt: T0,
      updatedAt: T0,
    });
  });

  it("keeps fields the update leaves out and clears fields set to null", () => {
    const first = applyReadoutUpdate(
      undefined,
      { id: "tests", title: "Tests", detail: "starting", progress: { value: 1, max: 10 } },
      T0,
    );
    const next = applyReadoutUpdate(first, { id: "tests", detail: null, state: "done" }, T1);
    expect(next).toEqual({
      id: "tests",
      title: "Tests",
      state: "done",
      progress: { value: 1, max: 10 },
      startedAt: T0,
      updatedAt: T1,
    });
  });

  it("keeps the kind a readout started with", () => {
    const first: Readout = {
      ...applyReadoutUpdate(undefined, { id: "check" }, T0),
      kind: "command",
    };
    expect(applyReadoutUpdate(first, { id: "check", progress: { value: 3 } }, T1).kind).toBe(
      "command",
    );
  });

  it("appends pushed spark points and drops the oldest past the limit", () => {
    const first = applyReadoutUpdate(
      undefined,
      { id: "p50", spark: { values: Array.from({ length: 59 }, (_, index) => index), unit: "ms" } },
      T0,
    );
    const next = applyReadoutUpdate(first, { id: "p50", sparkPush: [100, 101] }, T1);
    expect(next.spark?.unit).toBe("ms");
    expect(next.spark?.values).toHaveLength(60);
    expect(next.spark?.values.at(0)).toBe(1);
    expect(next.spark?.values.slice(-2)).toEqual([100, 101]);
  });

  it("starts a spark series from pushed points alone", () => {
    expect(applyReadoutUpdate(undefined, { id: "p50", sparkPush: [3] }, T0).spark).toEqual({
      values: [3],
    });
  });
});

describe("nextReadoutPace", () => {
  const at = (value: number, updatedAt: string, max = 100): Readout => ({
    id: "tests",
    title: "Tests",
    state: "running",
    progress: { value, max },
    startedAt: T0,
    updatedAt,
  });

  it("measures the rate from successive updates by server time", () => {
    const first = nextReadoutPace(undefined, at(10, T0));
    expect(first?.rate).toBeUndefined();
    const second = nextReadoutPace(first, at(30, T1));
    expect(second?.rate).toBeCloseTo(20 / 1000);
    expect(readoutEta(second, at(30, T1))).toBeCloseTo(3500);
  });

  it("smooths the rate so one burst does not swing the estimate", () => {
    const second = nextReadoutPace(nextReadoutPace(undefined, at(0, T0)), at(10, T1));
    const third = nextReadoutPace(second, at(50, T2));
    expect(third?.rate).toBeGreaterThan(10 / 1000);
    expect(third?.rate).toBeLessThan(40 / 1000);
  });

  it("forgets the rate when progress goes backwards", () => {
    const second = nextReadoutPace(nextReadoutPace(undefined, at(50, T0)), at(60, T1));
    expect(nextReadoutPace(second, at(5, T2))?.rate).toBeUndefined();
  });

  it("has no estimate without a known end", () => {
    const pace = nextReadoutPace(nextReadoutPace(undefined, at(0, T0)), at(10, T1));
    expect(readoutEta(pace, { ...at(10, T1), progress: { value: 10 } })).toBeUndefined();
  });
});

describe("readoutSummary", () => {
  it("states the outcome in one line an agent can read back", () => {
    expect(
      readoutSummary({
        id: "tests",
        title: "Tests",
        state: "failed",
        detail: "2 suites timed out",
        progress: { value: 2010, max: 2010, unit: "tests" },
        stats: [
          { label: "passed", value: 1996, tone: "success" },
          { label: "failed", value: 14, tone: "error" },
        ],
        startedAt: T0,
        updatedAt: T2,
      }),
    ).toBe("Tests (failed): 2010/2010 tests; passed 1996, failed 14; 2 suites timed out");
  });

  it("names only the state when there is nothing else", () => {
    expect(
      readoutSummary({ id: "x", title: "Deploy", state: "done", startedAt: T0, updatedAt: T1 }),
    ).toBe("Deploy (done)");
  });
});

describe("arrangeReadouts", () => {
  const make = (id: string, startedAt: string, kind?: "command"): Readout => ({
    id,
    title: id,
    state: "running",
    startedAt,
    updatedAt: startedAt,
    ...(kind === undefined ? {} : { kind }),
  });

  it("nests command readouts under the newest readout the agent started", () => {
    const swarm = make("swarm", T0);
    const deploy = make("deploy", T1);
    const check = make("check", T2, "command");
    expect(arrangeReadouts([swarm, check, deploy])).toEqual([
      { readout: swarm, children: [], primary: false },
      { readout: deploy, children: [check], primary: true },
    ]);
  });

  it("shows command readouts on their own when the agent has none", () => {
    const check = make("check", T0, "command");
    const build = make("build", T1, "command");
    expect(arrangeReadouts([check, build])).toEqual([
      { readout: check, children: [], primary: false },
      { readout: build, children: [], primary: false },
    ]);
  });
});
