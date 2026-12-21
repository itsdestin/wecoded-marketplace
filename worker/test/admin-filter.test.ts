import { describe, it, expect } from "vitest";
import {
  cleanupClause,
  cleanupRowsClause,
  countedClause,
  cutoverClause,
  localTimestampExpr,
  myDevicesClause,
  myDevicesRows,
  platformClause,
  versionClause,
} from "../src/lib/admin-filter";

describe("myDevicesClause (rule 2: your devices)", () => {
  it("still leaves out team devices when KNOWN_DEV_DEVICES is unset", () => {
    expect(myDevicesClause({ KNOWN_DEV_DEVICES: "" } as any, false)).toBe("AND blob8 != 'team'");
    expect(myDevicesClause({ KNOWN_DEV_DEVICES: undefined } as any, false)).toBe("AND blob8 != 'team'");
  });

  it("returns empty string when your devices are included", () => {
    expect(myDevicesClause({ KNOWN_DEV_DEVICES: "a".repeat(64) } as any, true)).toBe("");
  });

  it("returns NOT IN clause for valid 64-hex hashes", () => {
    const env = {
      KNOWN_DEV_DEVICES: `${"a".repeat(64)},${"b".repeat(64)}`,
    } as any;
    const clause = myDevicesClause(env, false);
    expect(clause).toBe(`AND blob8 != 'team' AND blob2 NOT IN ('${"a".repeat(64)}','${"b".repeat(64)}')`);
  });

  it("strips non-hex characters defensively", () => {
    const env = {
      KNOWN_DEV_DEVICES: `${"a".repeat(64)}'); DROP TABLE--`,
    } as any;
    const clause = myDevicesClause(env, false);
    // The injection attempt is reduced to hex chars only; the dropped string
    // becomes a < 64-char hash and is rejected by the length filter.
    expect(clause).toBe(`AND blob8 != 'team' AND blob2 NOT IN ('${"a".repeat(64)}')`);
  });

  it("rejects hashes that aren't exactly 64 hex chars", () => {
    const env = {
      KNOWN_DEV_DEVICES: `short,${"a".repeat(64)},${"b".repeat(63)}`,
    } as any;
    const clause = myDevicesClause(env, false);
    expect(clause).toBe(`AND blob8 != 'team' AND blob2 NOT IN ('${"a".repeat(64)}')`);
  });
});

describe("cutoverClause", () => {
  it("returns empty when CUTOVER_TIMESTAMP is unset", () => {
    expect(cutoverClause({ CUTOVER_TIMESTAMP: "" } as any)).toBe("");
    expect(cutoverClause({ CUTOVER_TIMESTAMP: undefined } as any)).toBe("");
  });

  it("returns AND clause when set", () => {
    expect(cutoverClause({ CUTOVER_TIMESTAMP: "2026-05-15T00:00:00Z" } as any))
      .toBe("AND timestamp > toDateTime('2026-05-15T00:00:00Z')");
  });

  it("strips characters that would break SQL string quoting", () => {
    // ISO 8601 chars only: digits, T, Z, :, -, .. Apostrophes and other risky
    // chars get filtered.
    expect(cutoverClause({ CUTOVER_TIMESTAMP: "2026-05-15'); DROP--" } as any))
      .toBe("AND timestamp > toDateTime('2026-05-15')");
  });
});

describe("localTimestampExpr", () => {
  it("falls back to plain timestamp when unset, empty or zero", () => {
    expect(localTimestampExpr(undefined)).toBe("timestamp");
    expect(localTimestampExpr("")).toBe("timestamp");
    expect(localTimestampExpr("0")).toBe("timestamp");
    expect(localTimestampExpr("-0")).toBe("timestamp");
  });

  it("adds positive offsets as a quoted MINUTE interval", () => {
    expect(localTimestampExpr("60")).toBe("(timestamp + INTERVAL '60' MINUTE)");
    expect(localTimestampExpr("840")).toBe("(timestamp + INTERVAL '840' MINUTE)");
  });

  it("subtracts the absolute value of negative offsets", () => {
    expect(localTimestampExpr("-300")).toBe("(timestamp - INTERVAL '300' MINUTE)");
    expect(localTimestampExpr("-840")).toBe("(timestamp - INTERVAL '840' MINUTE)");
  });

  it("emits normalized digits, not the raw input", () => {
    expect(localTimestampExpr("0060")).toBe("(timestamp + INTERVAL '60' MINUTE)");
  });

  it("rejects offsets outside ±840", () => {
    expect(localTimestampExpr("841")).toBe("timestamp");
    expect(localTimestampExpr("-841")).toBe("timestamp");
    expect(localTimestampExpr("9999")).toBe("timestamp");
  });

  it("rejects non-integer shapes and injection attempts", () => {
    for (const bad of [
      "abc", "1.5", "1e3", " 60", "60 ", "+60", "60\n", "00060", "--60",
      "60' MINUTE) OR 1=1 --", "60; DROP TABLE x", "0x3c", "Infinity",
    ]) {
      expect(localTimestampExpr(bad)).toBe("timestamp");
    }
  });
});

describe("platformClause", () => {
  it("counts a check-in with no OS as a phone, whatever platform it claimed", () => {
    expect(platformClause("desktop")).toBe("AND blob4 = 'desktop' AND blob5 != ''");
    expect(platformClause("android")).toBe("AND (blob4 = 'android' OR blob5 = '')");
  });

  it("accepts the three computer systems", () => {
    expect(platformClause("win")).toBe("AND blob4 = 'desktop' AND blob5 = 'win'");
    expect(platformClause("mac")).toBe("AND blob4 = 'desktop' AND blob5 = 'mac'");
    expect(platformClause("linux")).toBe("AND blob4 = 'desktop' AND blob5 = 'linux'");
  });

  it("drops anything else, including case variants and injection", () => {
    for (const bad of [
      undefined, "", "ios", "Desktop", "ANDROID", " desktop", "desktop ",
      "desktop' OR '1'='1", "android'; DROP TABLE x --", "Win", "macos", "windows",
    ]) {
      expect(platformClause(bad)).toBe("");
    }
  });
});

describe("versionClause", () => {
  it("accepts semver-like versions incl. prerelease and build suffixes", () => {
    expect(versionClause("1.2.3")).toBe("AND blob3 = '1.2.3'");
    expect(versionClause("1.4.0-releasetest")).toBe("AND blob3 = '1.4.0-releasetest'");
    expect(versionClause("1.4.0+abc.1")).toBe("AND blob3 = '1.4.0+abc.1'");
    expect(versionClause("v".repeat(64))).toBe(`AND blob3 = '${"v".repeat(64)}'`);
  });

  it("drops empty, over-long and out-of-charset values", () => {
    for (const bad of [
      undefined, "", "v".repeat(65), "1.0 beta", "1.0'", "1';DROP", "1.0\\",
      "1.0;--", "1.0' OR '1'='1", "1.0\n", "1.0%",
    ]) {
      expect(versionClause(bad)).toBe("");
    }
  });
});

describe("cleanupClause (rule 3: old mistakes, always on)", () => {
  it("removes exactly the user-approved historical CI versions", () => {
    expect(cleanupClause()).toContain(
      "blob3 IN ('1.2.4-releasetest','1.3.0-beta','1.3.0-beta.71','1.3.0-beta.73','1.3.0-beta.74','1.3.0-beta.77','1.3.0-beta.78','1.3.0-beta.79','1.3.0-beta.81','1.3.0-beta.84','1.3.0-beta.85','1.3.0-beta.86')"
    );
  });

  it("preserves the published prereleases that were not selected for removal", () => {
    const clause = cleanupClause();
    for (const version of ["1.3.0-beta.72", "1.3.0-beta.75", "1.3.0-beta.76", "1.3.0-beta.80", "1.3.1-beta.87"]) {
      expect(clause).not.toContain(`'${version}'`);
    }
  });

  it("removes every test-build version name, including dotted -dev and -test builds", () => {
    const clause = cleanupClause();
    for (const p of ["%-releasetest", "%-dev", "%-dev.%", "%-test", "%-test.%"]) expect(clause).toContain(`blob3 LIKE '${p}'`);
  });

  it("removes the release walk-through's GitHub machines by version, system and minutes", () => {
    const clause = cleanupClause();
    expect(clause).toContain(
      "(blob4 = 'desktop' AND blob5 IN ('win','mac') AND blob3 = '1.3.4' AND timestamp >= toDateTime('2026-12-13 10:55:00') AND timestamp < toDateTime('2026-12-13 10:59:00'))"
    );
    expect(clause).toContain("blob3 = '1.3.3' AND timestamp >= toDateTime('2026-11-03 03:44:00')");
  });

  it("removes winget's validation install on Windows only", () => {
    expect(cleanupClause()).toContain(
      "(blob4 = 'desktop' AND blob5 IN ('win') AND blob3 = '1.3.5' AND timestamp >= toDateTime('2026-12-14 03:48:00') AND timestamp < toDateTime('2026-12-14 03:56:00'))"
    );
  });

  it("is one negated condition, and the counting form is its exact opposite", () => {
    const keep = cleanupClause();
    const drop = cleanupRowsClause();
    expect(keep.startsWith("AND NOT (")).toBe(true);
    expect(drop).toBe(keep.replace("AND NOT (", "AND ("));
  });
});

describe("countedClause (rules 2 + 3)", () => {
  it("applies your devices and the cleanup list by default", () => {
    const env = { KNOWN_DEV_DEVICES: "a".repeat(64) } as any;
    expect(countedClause(env, false)).toBe(`${myDevicesClause(env, false)} ${cleanupClause()}`);
  });

  it("keeps the cleanup list when your devices are included", () => {
    expect(countedClause({ KNOWN_DEV_DEVICES: "a".repeat(64) } as any, true)).toBe(cleanupClause());
  });
});

describe("myDevicesRows", () => {
  it("matches team devices, and listed devices when the list has any", () => {
    expect(myDevicesRows({ KNOWN_DEV_DEVICES: "" } as any)).toBe("blob8 = 'team'");
    expect(myDevicesRows({ KNOWN_DEV_DEVICES: "b".repeat(64) } as any)).toBe(`(blob8 = 'team' OR blob2 IN ('${"b".repeat(64)}'))`);
  });
});

describe("since_version helpers", () => {
  it("accepts only a plain X.Y.Z floor", async () => {
    const { parseVersionFloor } = await import("../src/lib/admin-filter");
    expect(parseVersionFloor("1.3.6")).toEqual([1, 3, 6]);
    for (const bad of [undefined, "", "1.3", "1.3.6-beta", "1.3.6'", "x.y.z"]) expect(parseVersionFloor(bad)).toBeNull();
  });

  it("keeps releases at or above the floor, compared as numbers", async () => {
    const { versionsAtLeast } = await import("../src/lib/admin-filter");
    const seen = ["1.3.4", "1.3.5", "1.3.6", "1.3.10", "1.4.0", "1.3.6-beta.2", "1.3.7-beta.1", "2.0.0+abc", "1.3.6';DROP", "junk", "0.9.9"];
    expect(versionsAtLeast(seen, [1, 3, 6])).toEqual(["1.3.10", "1.3.6", "1.3.7-beta.1", "1.4.0", "2.0.0+abc"]);
  });

  it("turns an empty set into a list that matches nothing", async () => {
    const { versionListSql } = await import("../src/lib/admin-filter");
    expect(versionListSql([])).toBe("('0.0.0-none')");
    expect(versionListSql(["1.3.6", "1.3.7"])).toBe("('1.3.6','1.3.7')");
  });
});
