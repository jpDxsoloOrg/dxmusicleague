// DynamoRepository league-META mapping tests — fully offline. No SDK client is
// constructed and nothing leaves the process: the repository's document
// client is swapped for an in-process fake that stores items in a Map, so
// these exercise only our own item <-> League mapping (e.g. the `format`
// attribute: written on create, defaulted to "standard" on legacy rows) and
// the head-to-head freeze's conditional writes (HTH-03): the write-once
// UpdateItem, its re-plan, the season-gated join transaction, and the
// strongly consistent read the freeze checks itself with; plus the W/L/D
// counters on the existing STANDING# item (HTH-04), head-to-head `picks` on
// the existing BALLOT# item (HTH-06), and the once-only reveal (HTH-07): its
// transaction (conditional round write with the pinned `h2hDeparted` /
// `h2hTally` + every W/L/D increment), the settle-guarded round write, and
// the strongly consistent round read; and the once-only standard reveal
// (BUG-04): the same transaction with one in-place points increment per
// player (a submitter's results summed), and its fallback past the cap, with
// the per-song tally it pins on the round put (`pointsTally`, BUG-18); and
// how both reveals' settle-guarded writes survive DynamoDB's transaction
// conflicts (two overlapping reveals: the later one is sent again and loses
// the claim cleanly), modelled by an in-flight-transaction fake; and the
// strongly consistent ballot Query both reveals tally from (BUG-05); and the
// rematch pointer (BUG-13): its write-once conditional UpdateItem on META and
// the stale-pointer replacement, its mapping, the strongly consistent cascade
// delete a losing rematch discards its league with, and `rematchLeague` run
// over this repository (concurrent requests leave one league, no orphans).

import { test } from "node:test";
import assert from "node:assert/strict";
import { BatchWriteCommand, DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoRepository, isTransactionConflict, retryOnTransactionConflict } from "./dynamo.ts";
import { MemoryUserDirectory } from "./memory.ts";
import { rematchLeague } from "../handlers/leagues.ts";
import { DEFAULT_LEAGUE_SETTINGS } from "../domain/types.ts";
import type { Ballot, League, Round } from "../domain/types.ts";

type Item = Record<string, unknown>;

/** Split `expr` on a top-level ` AND ` / ` OR ` (outside parentheses). */
function splitTop(expr: string, op: "AND" | "OR"): string[] {
  const sep = ` ${op} `;
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === "(") depth++;
    else if (expr[i] === ")") depth--;
    else if (depth === 0 && expr.startsWith(sep, i)) {
      parts.push(expr.slice(start, i).trim());
      start = i + sep.length;
      i = start - 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

/** Evaluate the small ConditionExpression subset the repo uses against an
 *  item, with DynamoDB's semantics: clauses joined by OR / AND (AND binds
 *  tighter; parentheses group), each one of `attribute_exists(a)`,
 *  `attribute_not_exists(a)`, `size(a) = :v`, `contains(a, :v)` (list
 *  membership), `a = :v` or `a <> :v` (`#name` placeholders resolved through
 *  `names`). A function over a missing attribute is false; so is any
 *  comparison with one here (the repo never compares a possibly-missing
 *  attribute, so the fake needn't model DynamoDB's rule for `<>` there). */
function conditionHolds(
  expression: string | undefined,
  item: Item | undefined,
  values: Item = {},
  names: Record<string, string> = {},
): boolean {
  if (!expression) return true;
  const expr = expression.trim();
  const ors = splitTop(expr, "OR");
  if (ors.length > 1) return ors.some((e) => conditionHolds(e, item, values, names));
  const ands = splitTop(expr, "AND");
  if (ands.length > 1) return ands.every((e) => conditionHolds(e, item, values, names));
  if (expr.startsWith("(") && expr.endsWith(")")) return conditionHolds(expr.slice(1, -1), item, values, names);

  const attr = (name: string) => (item === undefined ? undefined : item[names[name] ?? name]);
  let m = expr.match(/^(attribute_exists|attribute_not_exists)\((\w+)\)$/);
  if (m) return (attr(m[2]!) !== undefined) === (m[1] === "attribute_exists");
  m = expr.match(/^size\((\w+)\)\s*=\s*(:\w+)$/);
  if (m) {
    const v = attr(m[1]!);
    return (Array.isArray(v) || typeof v === "string") && v.length === values[m[2]!];
  }
  m = expr.match(/^contains\((\w+),\s*(:\w+)\)$/);
  if (m) {
    const v = attr(m[1]!);
    return Array.isArray(v) && v.includes(values[m[2]!]);
  }
  m = expr.match(/^([#\w]+)\s*(=|<>)\s*(:\w+)$/);
  if (m) {
    const v = attr(m[1]!);
    if (v === undefined) return false;
    return m[2] === "=" ? v === values[m[3]!] : v !== values[m[3]!];
  }
  throw new Error(`fake doc client: unsupported condition ${expr}`);
}

/** A DynamoRepository over a Map-backed fake of the commands the league
 *  read/write path uses. Built without running the constructor, so no
 *  DynamoDBClient (credentials/region/network) is ever created. Every
 *  command sent is recorded in `sent`. */
function fakeRepo(): { repo: DynamoRepository; table: Map<string, Item>; sent: unknown[] } {
  const table = new Map<string, Item>();
  const sent: unknown[] = [];
  const key = (pk: unknown, sk: unknown) => `${String(pk)}|${String(sk)}`;
  const send = async (cmd: unknown): Promise<unknown> => {
    sent.push(cmd);
    if (cmd instanceof UpdateCommand) {
      // The SET subset `applySetExpression` models (plain `a = :x` and the
      // `if_not_exists(a, :zero) + :d` counters), guarded by the condition —
      // like DynamoDB, a failed condition throws ConditionalCheckFailedException
      // and writes nothing.
      const k = key(cmd.input.Key?.PK, cmd.input.Key?.SK);
      const existing = table.get(k);
      if (!conditionHolds(cmd.input.ConditionExpression, existing, cmd.input.ExpressionAttributeValues, cmd.input.ExpressionAttributeNames)) {
        throw Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
      }
      const next: Item = { ...(existing ?? { PK: cmd.input.Key?.PK, SK: cmd.input.Key?.SK }) };
      applySetExpression(
        next,
        cmd.input.UpdateExpression ?? "",
        cmd.input.ExpressionAttributeNames ?? {},
        structuredClone(cmd.input.ExpressionAttributeValues ?? {}),
      );
      table.set(k, next);
      return {};
    }
    if (cmd instanceof TransactWriteCommand) {
      // All-or-nothing, like DynamoDB: every item's condition (ConditionCheck,
      // or a conditional Put / Update) is evaluated first; one failure
      // cancels the whole transaction (writing nothing) with a reason per
      // item. Then the Puts (JSON round-trip = removeUndefinedValues) and the
      // Updates (applySetExpression) apply. Like DynamoDB, it refuses more
      // than 100 items or two operations on the same item.
      const items = cmd.input.TransactItems ?? [];
      if (items.length > 100) throw Object.assign(new Error("Too many items"), { name: "ValidationException" });
      const target = (t: (typeof items)[number]) => {
        const op = t.ConditionCheck ?? t.Update ?? t.Put;
        const k = t.Put ? { PK: t.Put.Item?.PK, SK: t.Put.Item?.SK } : (op as { Key?: Item }).Key;
        return { op: op as { ConditionExpression?: string; ExpressionAttributeValues?: Item; ExpressionAttributeNames?: Record<string, string> }, k: key(k?.PK, k?.SK) };
      };
      const keys = items.map((t) => target(t).k);
      if (new Set(keys).size !== keys.length) throw Object.assign(new Error("Duplicate item"), { name: "ValidationException" });
      const reasons = items.map((t) => {
        const { op, k } = target(t);
        const holds = conditionHolds(op.ConditionExpression, table.get(k), op.ExpressionAttributeValues, op.ExpressionAttributeNames);
        return holds ? "None" : "ConditionalCheckFailed";
      });
      if (reasons.some((code) => code !== "None")) {
        throw Object.assign(new Error("Transaction cancelled"), {
          name: "TransactionCanceledException",
          CancellationReasons: reasons.map((Code) => ({ Code })),
        });
      }
      for (const t of items) {
        if (t.Put) {
          const it = JSON.parse(JSON.stringify(t.Put.Item ?? {})) as Item;
          table.set(key(it.PK, it.SK), it);
        } else if (t.Update) {
          const k = key(t.Update.Key?.PK, t.Update.Key?.SK);
          const next: Item = { ...(table.get(k) ?? { PK: t.Update.Key?.PK, SK: t.Update.Key?.SK }) };
          applySetExpression(
            next, t.Update.UpdateExpression ?? "", t.Update.ExpressionAttributeNames ?? {},
            structuredClone(t.Update.ExpressionAttributeValues ?? {}),
          );
          table.set(k, next);
        }
      }
      return {};
    }
    if (cmd instanceof PutCommand) {
      // A whole-item write. JSON round-trip = the real client's
      // removeUndefinedValues: an undefined attribute is never stored.
      const it = JSON.parse(JSON.stringify(cmd.input.Item ?? {})) as Item;
      if (!conditionHolds(cmd.input.ConditionExpression, table.get(key(it.PK, it.SK)), cmd.input.ExpressionAttributeValues, cmd.input.ExpressionAttributeNames)) {
        throw Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
      }
      table.set(key(it.PK, it.SK), it);
      return {};
    }
    if (cmd instanceof GetCommand) {
      const it = table.get(key(cmd.input.Key?.PK, cmd.input.Key?.SK));
      return { Item: it ? structuredClone(it) : undefined };
    }
    if (cmd instanceof QueryCommand) {
      const values = cmd.input.ExpressionAttributeValues ?? {};
      const pk = values[":pk"];
      const prefix = String(values[":m"] ?? values[":s"] ?? values[":b"] ?? values[":r"] ?? "");
      return { Items: [...table.values()].filter((it) => it.PK === pk && String(it.SK).startsWith(prefix)) };
    }
    if (cmd instanceof DeleteCommand) {
      table.delete(key(cmd.input.Key?.PK, cmd.input.Key?.SK));
      return {};
    }
    if (cmd instanceof BatchWriteCommand) {
      // deleteLeague's cascade: batches of DeleteRequests (a missing key is a no-op).
      for (const requests of Object.values(cmd.input.RequestItems ?? {})) {
        for (const r of requests) {
          if (!r.DeleteRequest) throw new Error("fake doc client: only DeleteRequest batches are modelled");
          table.delete(key(r.DeleteRequest.Key?.PK, r.DeleteRequest.Key?.SK));
        }
      }
      return {};
    }
    throw new Error(`fake doc client: unexpected command ${(cmd as object).constructor.name}`);
  };
  const repo = Object.create(DynamoRepository.prototype) as DynamoRepository;
  Object.assign(repo, { tableName: "MusicLeague-test", doc: { send } });
  return { repo, table, sent };
}

/** Evaluate the subset of UpdateExpression syntax the repository writes —
 *  `SET a = :v, b = if_not_exists(b, :zero) + :d, ...` (with optional `#name`
 *  placeholders) — against one item, the way DynamoDB would. Anything else
 *  throws, so an expression this fake can't faithfully model fails loudly. */
function applySetExpression(item: Item, expr: string, names: Record<string, string>, values: Record<string, unknown>): void {
  const m = expr.match(/^SET\s+(.+?)(?:\s+REMOVE\s+(.+))?$/s);
  if (!m) throw new Error(`fake doc client: unsupported UpdateExpression ${expr}`);
  const removed = (m[2] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const attr = (tok: string) => (tok.startsWith("#") ? names[tok] : tok) ?? tok;
  const value = (tok: string) => {
    if (!(tok in values)) throw new Error(`fake doc client: no value for ${tok}`);
    return values[tok];
  };
  // Split on top-level commas only (if_not_exists(...) has one inside).
  const clauses: string[] = [];
  let depth = 0, start = 0;
  const body = m[1]!;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "(") depth++;
    else if (body[i] === ")") depth--;
    else if (body[i] === "," && depth === 0) { clauses.push(body.slice(start, i)); start = i + 1; }
  }
  clauses.push(body.slice(start));
  for (const clause of clauses) {
    const [lhs, rhs] = clause.split("=").map((t) => t.trim()) as [string, string];
    const inc = rhs.match(/^if_not_exists\(\s*([#\w]+)\s*,\s*(:\w+)\s*\)\s*\+\s*(:\w+)$/);
    if (inc) {
      if (attr(inc[1]!) !== attr(lhs)) throw new Error(`fake doc client: if_not_exists on another attribute in ${clause}`);
      const current = item[attr(lhs)] ?? value(inc[2]!);
      item[attr(lhs)] = (current as number) + (value(inc[3]!) as number);
    } else if (/^:\w+$/.test(rhs)) {
      item[attr(lhs)] = value(rhs);
    } else {
      throw new Error(`fake doc client: unsupported SET clause ${clause}`);
    }
  }
  for (const tok of removed) delete item[attr(tok)];
}

function league(over: Partial<League> = {}): League {
  return {
    id: "lg-1", name: "League", ownerId: "u-owner", musicProvider: "mock", format: "standard",
    settings: DEFAULT_LEAGUE_SETTINGS, memberIds: ["u-owner"], inviteCode: "DXL-AAAAAA",
    visibility: "private", roundCount: 3, progression: "manual", ...over,
  };
}

test("createLeague writes `format` onto the META item and getLeague reads it back", async () => {
  const { repo, table } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead" }));
  assert.equal(table.get("LEAGUE#h2h|META")?.format, "headToHead");
  assert.equal((await repo.getLeague("h2h"))?.format, "headToHead");

  await repo.createLeague(league({ id: "std" }));
  assert.equal(table.get("LEAGUE#std|META")?.format, "standard");
  assert.equal((await repo.getLeague("std"))?.format, "standard");
});

test("a legacy META row with no `format` attribute reads as standard (no migration)", async () => {
  const { repo, table } = fakeRepo();
  await repo.createLeague(league({ id: "old" }));
  const meta = table.get("LEAGUE#old|META")!;
  delete meta.format; // exactly what a pre-format league's stored item looks like
  assert.equal("format" in meta, false);

  const read = await repo.getLeague("old");
  assert.equal(read?.format, "standard");
  assert.deepEqual(read?.memberIds, ["u-owner"]);
  // And it serializes with the field present — nothing undefined leaks out.
  assert.equal(JSON.parse(JSON.stringify(read)).format, "standard");
});

// ---- Standing rows: W/L/D on the existing STANDING# item (HTH-04) ----

test("addStandingRecord increments W/L/D in place on the STANDING# item; points untouched", async () => {
  const { repo, table } = fakeRepo();
  await repo.addStandingPoints("lg-1", "u-me", 7); // the join seed + some banked points
  await repo.addStandingRecord("lg-1", "u-me", { wins: 1 });
  await repo.addStandingRecord("lg-1", "u-me", { wins: 1, losses: 1 });
  await repo.addStandingRecord("lg-1", "u-me", { draws: 1 });

  // One item, same key as the points row — no new entity, table or GSI.
  const keys = [...table.keys()];
  assert.deepEqual(keys, ["LEAGUE#lg-1|STANDING#u-me"]);
  assert.deepEqual(table.get("LEAGUE#lg-1|STANDING#u-me"), {
    PK: "LEAGUE#lg-1", SK: "STANDING#u-me", userId: "u-me", entity: "standing",
    points: 7, wins: 2, losses: 1, draws: 1,
  });
  assert.deepEqual(await repo.getStandings("lg-1"), [{ userId: "u-me", points: 7, wins: 2, losses: 1, draws: 1 }]);

  await repo.addStandingPoints("lg-1", "u-me", 3); // and points don't disturb the record
  assert.deepEqual(await repo.getStandings("lg-1"), [{ userId: "u-me", points: 10, wins: 2, losses: 1, draws: 1 }]);
});

test("addStandingRecord is a single atomic UpdateItem (if_not_exists + delta), never a read-modify-write", async () => {
  const { repo } = fakeRepo();
  const sent: unknown[] = [];
  const doc = (repo as unknown as { doc: { send: (c: unknown) => Promise<unknown> } }).doc;
  const inner = doc.send;
  doc.send = async (c: unknown) => { sent.push(c); return inner(c); };

  await repo.addStandingRecord("lg-1", "u-me", { draws: 1 });
  assert.equal(sent.length, 1);
  const cmd = sent[0];
  assert.ok(cmd instanceof UpdateCommand);
  assert.deepEqual(cmd.input.Key, { PK: "LEAGUE#lg-1", SK: "STANDING#u-me" });
  for (const name of ["wins", "losses", "draws"]) {
    const ph = Object.entries(cmd.input.ExpressionAttributeNames ?? {}).find(([, v]) => v === name)?.[0];
    assert.ok(ph, `${name} has a name placeholder`);
    assert.match(cmd.input.UpdateExpression ?? "", new RegExp(`${ph} = if_not_exists\\(${ph}, :zero\\) \\+ :`));
  }
  assert.equal((cmd.input.UpdateExpression ?? "").includes("points"), false);
});

test("a legacy STANDING# row (points only) reads back with a 0–0–0 record; a record-first row reads 0 points", async () => {
  const { repo, table } = fakeRepo();
  // Exactly what every live-beta standing item looks like today.
  table.set("LEAGUE#lg-1|STANDING#u-old", { PK: "LEAGUE#lg-1", SK: "STANDING#u-old", userId: "u-old", entity: "standing", points: 12 });
  await repo.addStandingRecord("lg-1", "u-new", { losses: 1 }); // no points write ever happened
  table.set("LEAGUE#lg-1|META", { PK: "LEAGUE#lg-1", SK: "META", name: "not a standing" });

  const rows = await repo.getStandings("lg-1");
  assert.deepEqual(rows, [
    { userId: "u-old", points: 12, wins: 0, losses: 0, draws: 0 },
    { userId: "u-new", points: 0, wins: 0, losses: 1, draws: 0 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows); // nothing undefined on the wire
});

test("addStandingRecord rejects a non-integer increment without writing", async () => {
  const { repo, table } = fakeRepo();
  await assert.rejects(repo.addStandingRecord("lg-1", "u-me", { wins: Number.NaN }), /integer/);
  assert.equal(table.size, 0);
});

// ---- head-to-head season freeze (HTH-03) ----

const FREEZE = { participants: ["u-3", "u-owner", "u-2"], salt: "0123456789abcdef0123456789abcdef", roundCount: 3 };

test("freezeH2HSeason: one conditional UpdateItem on META writes order, salt and roundCount; getLeague reads them back", async () => {
  const { repo, table, sent } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead", memberIds: ["u-owner", "u-2", "u-3"], roundCount: 8 }));
  assert.equal(table.get("LEAGUE#h2h|META")?.h2hParticipants, undefined); // un-frozen at creation
  sent.length = 0;

  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE), true);
  assert.equal(sent.length, 1);
  const update = sent[0] as UpdateCommand;
  assert.ok(update instanceof UpdateCommand);
  assert.deepEqual(update.input.Key, { PK: "LEAGUE#h2h", SK: "META" });
  assert.match(update.input.ConditionExpression ?? "", /attribute_not_exists\(h2hParticipants\)/);
  assert.match(update.input.ConditionExpression ?? "", /attribute_exists\(PK\)/);

  const meta = table.get("LEAGUE#h2h|META")!;
  assert.deepEqual(meta.h2hParticipants, FREEZE.participants);
  assert.equal(meta.h2hSalt, FREEZE.salt);
  assert.equal(meta.roundCount, 3); // overrides the 8 typed at creation
  assert.equal(meta.name, "League"); // the rest of META untouched

  const read = (await repo.getLeague("h2h"))!;
  assert.deepEqual(read.h2hParticipants, FREEZE.participants);
  assert.equal(read.h2hSalt, FREEZE.salt);
  assert.equal(read.roundCount, 3);
  assert.deepEqual(read.memberIds.sort(), ["u-2", "u-3", "u-owner"]);
});

test("freezeH2HSeason is once: a second call fails the condition, returns false, and the first order stands", async () => {
  const { repo, table } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead" }));
  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE), true);
  const reshuffle = { participants: ["u-2", "u-3", "u-owner"], salt: "f".repeat(32), roundCount: 3 };
  assert.equal(await repo.freezeH2HSeason("h2h", reshuffle), false);
  assert.deepEqual(table.get("LEAGUE#h2h|META")?.h2hParticipants, FREEZE.participants);
  assert.equal(table.get("LEAGUE#h2h|META")?.h2hSalt, FREEZE.salt);
});

test("freezeH2HSeason on a missing league writes no phantom META and returns false; other errors propagate", async () => {
  const { repo, table } = fakeRepo();
  assert.equal(await repo.freezeH2HSeason("gone", FREEZE), false);
  assert.equal(table.has("LEAGUE#gone|META"), false);

  const boom = fakeRepo();
  Object.assign(boom.repo, {
    doc: { send: async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); } },
  });
  await assert.rejects(boom.repo.freezeH2HSeason("h2h", FREEZE), /throttled/);
});

test("un-frozen and legacy META rows read back with no h2h fields; createLeague persists them only when given", async () => {
  const { repo, table } = fakeRepo();
  await repo.createLeague(league({ id: "std" }));
  const plain = (await repo.getLeague("std"))!;
  assert.equal(plain.h2hParticipants, undefined);
  assert.equal(plain.h2hSalt, undefined);
  const json = JSON.parse(JSON.stringify(plain));
  assert.equal("h2hParticipants" in json, false);
  assert.equal("h2hSalt" in json, false);

  // A META item that already carries a freeze (e.g. a seeded fixture) round-trips.
  await repo.createLeague(league({ id: "seeded", format: "headToHead", h2hParticipants: ["u-owner", "u-2"], h2hSalt: "a".repeat(32), roundCount: 1 }));
  assert.deepEqual(table.get("LEAGUE#seeded|META")?.h2hParticipants, ["u-owner", "u-2"]);
  assert.deepEqual((await repo.getLeague("seeded"))?.h2hParticipants, ["u-owner", "u-2"]);
  assert.equal((await repo.getLeague("seeded"))?.h2hSalt, "a".repeat(32));
});

test("an empty stored h2hParticipants counts as un-frozen, exactly as seasonLocked says: the freeze lands", async () => {
  const { repo, table } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead", h2hParticipants: [] }));
  assert.deepEqual(table.get("LEAGUE#h2h|META")?.h2hParticipants, []);
  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE), true);
  assert.deepEqual(table.get("LEAGUE#h2h|META")?.h2hParticipants, FREEZE.participants);
  // …and once it holds players it's frozen: a second freeze is refused.
  assert.equal(await repo.freezeH2HSeason("h2h", { ...FREEZE, salt: "e".repeat(32) }), false);
});

test("freezeH2HSeason with replacesSalt re-plans only over that exact stored salt", async () => {
  const { repo, table, sent } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead" }));
  const replan = { participants: ["u-4", "u-owner", "u-3", "u-2"], salt: "9".repeat(32), roundCount: 3 };
  // Nothing frozen yet → no salt to replace → refused, nothing written.
  assert.equal(await repo.freezeH2HSeason("h2h", replan, FREEZE.salt), false);
  assert.equal(table.get("LEAGUE#h2h|META")?.h2hParticipants, undefined);

  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE), true);
  assert.equal(await repo.freezeH2HSeason("h2h", replan, "f".repeat(32)), false); // a salt we never read
  assert.deepEqual(table.get("LEAGUE#h2h|META")?.h2hParticipants, FREEZE.participants);

  sent.length = 0;
  assert.equal(await repo.freezeH2HSeason("h2h", replan, FREEZE.salt), true);
  const update = sent[0] as UpdateCommand;
  assert.match(update.input.ConditionExpression ?? "", /h2hSalt = :old/);
  assert.match(update.input.ConditionExpression ?? "", /attribute_exists\(PK\)/);
  const meta = table.get("LEAGUE#h2h|META")!;
  assert.deepEqual(meta.h2hParticipants, replan.participants);
  assert.equal(meta.h2hSalt, replan.salt);
  // The old salt is spent: replaying the same re-plan is refused.
  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE, FREEZE.salt), false);
  assert.equal(await repo.freezeH2HSeason("gone", replan, FREEZE.salt), false);
  assert.equal(table.has("LEAGUE#gone|META"), false);
});

test("unfreezeH2HSeason: one conditional UpdateItem removes order and salt, restores roundCount, and only over the exact salt", async () => {
  const { repo, table, sent } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead", roundCount: 8 }));
  // Un-frozen: no salt to replace → refused, nothing written.
  assert.equal(await repo.unfreezeH2HSeason("h2h", FREEZE.salt, 8), false);
  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE), true);
  assert.equal(table.get("LEAGUE#h2h|META")?.roundCount, 3);

  assert.equal(await repo.unfreezeH2HSeason("h2h", "f".repeat(32), 8), false); // a salt we never read
  assert.deepEqual(table.get("LEAGUE#h2h|META")?.h2hParticipants, FREEZE.participants);

  sent.length = 0;
  assert.equal(await repo.unfreezeH2HSeason("h2h", FREEZE.salt, 8), true);
  assert.equal(sent.length, 1);
  const update = sent[0] as UpdateCommand;
  assert.ok(update instanceof UpdateCommand);
  assert.deepEqual(update.input.Key, { PK: "LEAGUE#h2h", SK: "META" });
  assert.match(update.input.ConditionExpression ?? "", /attribute_exists\(PK\)/);
  assert.match(update.input.ConditionExpression ?? "", /h2hSalt = :old/);
  const meta = table.get("LEAGUE#h2h|META")!;
  assert.equal("h2hParticipants" in meta, false);
  assert.equal("h2hSalt" in meta, false);
  assert.equal(meta.roundCount, 8);
  assert.equal(meta.name, "League"); // the rest of META untouched
  // The lobby reads as un-frozen again, and can freeze afresh.
  assert.equal((await repo.getLeague("h2h"))?.h2hParticipants, undefined);
  assert.equal(await repo.unfreezeH2HSeason("h2h", FREEZE.salt, 8), false); // the salt is spent
  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE), true);
});

test("unfreezeH2HSeason on a missing league writes no phantom META and returns false; other errors propagate", async () => {
  const { repo, table } = fakeRepo();
  assert.equal(await repo.unfreezeH2HSeason("gone", FREEZE.salt, 8), false);
  assert.equal(table.has("LEAGUE#gone|META"), false);

  const boom = fakeRepo();
  Object.assign(boom.repo, {
    doc: { send: async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); } },
  });
  await assert.rejects(boom.repo.unfreezeH2HSeason("h2h", FREEZE.salt, 8), /throttled/);
});

test("addMemberUnlessSeasonLocked: one transaction (META season check + MEMBER# put) — open lobby joins; after the freeze nobody does, a participant who left included (HTH-14)", async () => {
  const { repo, table, sent } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead", memberIds: ["u-owner", "u-2"] }));

  sent.length = 0;
  const joined = await repo.addMemberUnlessSeasonLocked("h2h", "u-3");
  assert.deepEqual(joined?.memberIds.sort(), ["u-2", "u-3", "u-owner"]);
  const tx = sent[0] as TransactWriteCommand;
  assert.ok(tx instanceof TransactWriteCommand);
  const [check, put] = tx.input.TransactItems ?? [];
  assert.deepEqual(check?.ConditionCheck?.Key, { PK: "LEAGUE#h2h", SK: "META" });
  assert.equal(
    check?.ConditionCheck?.ConditionExpression,
    "attribute_not_exists(h2hParticipants) OR size(h2hParticipants) = :zero",
    "not frozen — the whole condition: no per-joiner exception",
  );
  assert.deepEqual(check?.ConditionCheck?.ExpressionAttributeValues, { ":zero": 0 });
  assert.equal(put?.Put?.Item?.SK, "MEMBER#u-3");

  // Frozen (u-3 is in the order; u-late isn't): neither gets in.
  assert.equal(await repo.freezeH2HSeason("h2h", FREEZE), true);
  assert.ok(FREEZE.participants.includes("u-3"));
  assert.equal(await repo.addMemberUnlessSeasonLocked("h2h", "u-late"), undefined);
  assert.equal(table.has("LEAGUE#h2h|MEMBER#u-late"), false);
  table.delete("LEAGUE#h2h|MEMBER#u-3"); // u-3 leaves (what removeMember deletes)
  assert.equal(await repo.addMemberUnlessSeasonLocked("h2h", "u-3"), undefined, "leaving a locked season is permanent");
  assert.equal(table.has("LEAGUE#h2h|MEMBER#u-3"), false);
});

test("addMemberUnlessSeasonLocked: a cancellation that isn't the season check (e.g. a transaction conflict) propagates", async () => {
  const { repo } = fakeRepo();
  Object.assign(repo, {
    doc: {
      send: async () => {
        throw Object.assign(new Error("conflict"), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }],
        });
      },
    },
  });
  await assert.rejects(repo.addMemberUnlessSeasonLocked("h2h", "u-3"), /conflict/);
});

test("getLeague({ consistent: true }) reads META and members strongly consistently; the default read is unchanged", async () => {
  const { repo, sent } = fakeRepo();
  await repo.createLeague(league({ id: "h2h", format: "headToHead" }));
  sent.length = 0;
  await repo.getLeague("h2h");
  for (const cmd of sent as Array<GetCommand | QueryCommand>) assert.equal("ConsistentRead" in cmd.input, false);
  sent.length = 0;
  await repo.getLeague("h2h", { consistent: true });
  assert.equal(sent.length, 2);
  for (const cmd of sent as Array<GetCommand | QueryCommand>) assert.equal(cmd.input.ConsistentRead, true);
});

// ---- Ballots: head-to-head picks on the existing BALLOT# item (HTH-06) ----

test("an H2H ballot's picks round-trip on the same BALLOT#<voterId> item; a points ballot's item carries no picks attribute", async () => {
  const { repo, table } = fakeRepo();
  const h2h: Ballot = {
    roundId: "lg-1~0001", voterId: "u-me", allocations: {},
    picks: { "lg-1~0001~M0": "sub-a", "lg-1~0001~M1": "sub-d" },
    comments: { "sub-a": "nice" }, castAt: "2026-11-07T12:00:00.000Z",
  };
  const points: Ballot = {
    roundId: "lg-1~0001", voterId: "u-you", allocations: { "sub-a": 6, "sub-b": 4 }, downvotes: {},
    comments: {}, castAt: "2026-11-07T12:01:00.000Z",
  };
  await repo.putBallot(h2h);
  await repo.putBallot(points);

  // Same key scheme as ever — no new entity; picks is just another attribute.
  assert.deepEqual([...table.keys()].sort(), ["ROUND#lg-1~0001|BALLOT#u-me", "ROUND#lg-1~0001|BALLOT#u-you"]);
  assert.deepEqual(table.get("ROUND#lg-1~0001|BALLOT#u-me")?.picks, h2h.picks);
  assert.equal("picks" in table.get("ROUND#lg-1~0001|BALLOT#u-you")!, false);

  // (Compared as JSON: the existing mapping reads an absent `downvotes` as an
  // undefined-valued key, which is the same on the wire.)
  const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
  assert.deepEqual(json(await repo.getBallot("lg-1~0001", "u-me")), h2h);
  const readPoints = await repo.getBallot("lg-1~0001", "u-you");
  assert.deepEqual(json(readPoints), points);
  assert.equal("picks" in readPoints!, false, "a points ballot reads back without a picks key");
  const all = await repo.getBallotsForRound("lg-1~0001");
  assert.deepEqual(json(all.sort((x, y) => x.voterId.localeCompare(y.voterId))), [h2h, points]);

  // A re-cast overwrites the one item, picks included.
  await repo.putBallot({ ...h2h, picks: { "lg-1~0001~M0": "sub-b" }, castAt: "2026-11-07T13:00:00.000Z" });
  assert.deepEqual((await repo.getBallot("lg-1~0001", "u-me"))?.picks, { "lg-1~0001~M0": "sub-b" });
  assert.equal((await repo.getBallotsForRound("lg-1~0001")).length, 2);
});

test("getBallotsForRound({ consistent: true }) is a strongly consistent Query of the round's BALLOT# items (BUG-05: what both reveals tally); the default read is unchanged", async () => {
  const { repo, sent } = fakeRepo();
  const ballot = (voterId: string): Ballot => ({
    roundId: "lg-1~0001", voterId, allocations: { "sub-a": 10 }, comments: {}, castAt: "2026-11-07T12:00:00.000Z",
  });
  await repo.putBallot(ballot("u-me"));
  await repo.putBallot(ballot("u-you"));
  await repo.putBallot({ ...ballot("u-me"), roundId: "lg-1~0002" }); // another round's ballot
  sent.length = 0;
  const plain = await repo.getBallotsForRound("lg-1~0001");
  const strong = await repo.getBallotsForRound("lg-1~0001", { consistent: true });
  const unasked = await repo.getBallotsForRound("lg-1~0001", { consistent: false });
  const [plainCmd, strongCmd, unaskedCmd] = sent as [QueryCommand, QueryCommand, QueryCommand];
  assert.equal(sent.length, 3);
  for (const cmd of [plainCmd, strongCmd, unaskedCmd]) {
    assert.ok(cmd instanceof QueryCommand);
    assert.equal(cmd.input.KeyConditionExpression, "PK = :pk AND begins_with(SK, :b)");
    assert.deepEqual(cmd.input.ExpressionAttributeValues, { ":pk": "ROUND#lg-1~0001", ":b": "BALLOT#" });
  }
  assert.equal("ConsistentRead" in plainCmd.input, false);
  assert.equal(strongCmd.input.ConsistentRead, true);
  assert.equal("ConsistentRead" in unaskedCmd.input, false, "only `consistent: true` asks for it");
  // Same mapping either way.
  const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
  const voters = (bs: Ballot[]) => bs.map((b) => b.voterId).sort();
  assert.deepEqual(voters(plain), ["u-me", "u-you"]);
  assert.deepEqual(json(strong), json(plain));
  assert.deepEqual(json(unasked), json(plain));
});

// ---- Rounds: the once-only head-to-head reveal (HTH-07) ----

test("revealRoundOnce without records: one conditional PutItem — lands while the round is unsettled and pins h2hDeparted / h2hTally; refused (writing nothing) once revealed / complete, or for a missing round", async () => {
  const { repo, table, sent } = fakeRepo();
  const voting: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" };
  await repo.createRound(voting);
  // Rounds without the attributes (every standard round, any unrevealed one) read back without the keys.
  assert.equal("h2hDeparted" in table.get("LEAGUE#lg-1|ROUND#0001")!, false);
  assert.equal("h2hDeparted" in (await repo.getRound(voting.id))!, false);
  assert.equal("h2hTally" in (await repo.getRound(voting.id))!, false);

  const tally = [{ matchupId: "lg-1~0001~M0", votesA: 2, votesB: 1 }];
  sent.length = 0;
  assert.equal(await repo.revealRoundOnce({ ...voting, status: "revealed", h2hDeparted: ["u-gone"], h2hTally: tally }), true);
  assert.equal(sent.length, 1);
  const put = sent[0] as PutCommand;
  assert.ok(put instanceof PutCommand);
  assert.match(put.input.ConditionExpression ?? "", /attribute_exists\(PK\)/);
  assert.match(put.input.ConditionExpression ?? "", /#status <> :revealed AND #status <> :complete/);
  assert.deepEqual(put.input.ExpressionAttributeNames, { "#status": "status" });
  const item = table.get("LEAGUE#lg-1|ROUND#0001")!;
  assert.equal(item.status, "revealed");
  assert.deepEqual(item.h2hDeparted, ["u-gone"]);
  assert.deepEqual(item.h2hTally, tally);
  assert.deepEqual((await repo.getRound(voting.id))?.h2hDeparted, ["u-gone"]);
  assert.deepEqual((await repo.getRound(voting.id))?.h2hTally, tally);
  assert.deepEqual((await repo.getRoundsForLeague("lg-1"))[0]?.h2hTally, tally);

  // A second reveal (e.g. the loser of a race, holding a stale "voting" copy) writes nothing.
  assert.equal(await repo.revealRoundOnce({ ...voting, status: "revealed", h2hDeparted: [] }), false);
  assert.deepEqual(table.get("LEAGUE#lg-1|ROUND#0001")?.h2hDeparted, ["u-gone"]);

  // An ordinary round write (an owner's theme edit) keeps the pinned sets.
  await repo.updateRound({ ...(await repo.getRound(voting.id))!, theme: "Renamed" });
  assert.deepEqual((await repo.getRound(voting.id))?.h2hDeparted, ["u-gone"]);
  assert.deepEqual((await repo.getRound(voting.id))?.h2hTally, tally);

  // complete counts as settled too; an empty pinned set round-trips as an empty list.
  await repo.createRound({ ...voting, id: "lg-1~0002", index: 2, status: "complete" });
  assert.equal(await repo.revealRoundOnce({ ...voting, id: "lg-1~0002", index: 2, status: "revealed" }), false);
  await repo.createRound({ ...voting, id: "lg-1~0003", index: 3, status: "previewing" });
  assert.equal(await repo.revealRoundOnce({ ...voting, id: "lg-1~0003", index: 3, status: "revealed", h2hDeparted: [] }), true);
  assert.deepEqual((await repo.getRound("lg-1~0003"))?.h2hDeparted, []);

  // A missing round: no phantom item.
  assert.equal(await repo.revealRoundOnce({ ...voting, id: "lg-1~0009", index: 9, status: "revealed" }), false);
  assert.equal(table.has("LEAGUE#lg-1|ROUND#0009"), false);

  // Anything but a failed condition propagates.
  const boom = fakeRepo();
  Object.assign(boom.repo, {
    doc: { send: async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); } },
  });
  await assert.rejects(boom.repo.revealRoundOnce({ ...voting, status: "revealed" }), /throttled/);
});

/** Each STANDING# row's W/L/D in the fake table, by user. */
function storedRecords(table: Map<string, Item>): Record<string, string> {
  return Object.fromEntries(
    [...table.values()]
      .filter((it) => String(it.SK).startsWith("STANDING#"))
      .map((it) => [it.userId as string, `${it.wins ?? 0}-${it.losses ?? 0}-${it.draws ?? 0}`]),
  );
}

test("revealRoundOnce with records: ONE TransactWriteItems — the conditional round put plus every W/L/D increment — so the claim and the banking land together or not at all", async () => {
  const { repo, table, sent } = fakeRepo();
  const voting: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" };
  await repo.createRound(voting);
  await repo.addStandingPoints("lg-1", "u-a", 0); // an existing row (joined earlier)
  const recs = [
    { userId: "u-a", delta: { wins: 1 } },
    { userId: "u-b", delta: { losses: 1 } },
    { userId: "u-c", delta: { draws: 1 } },
  ];
  const claimed: Round = { ...voting, status: "revealed", h2hDeparted: [], h2hTally: [] };

  sent.length = 0;
  assert.equal(await repo.revealRoundOnce(claimed, recs), true);
  assert.equal(sent.length, 1, "one request");
  const tx = sent[0] as TransactWriteCommand;
  assert.ok(tx instanceof TransactWriteCommand);
  const items = tx.input.TransactItems!;
  assert.equal(items.length, 4);
  assert.match(items[0]!.Put?.ConditionExpression ?? "", /attribute_exists\(PK\) AND #status <> :revealed AND #status <> :complete/);
  assert.equal(items[0]!.Put?.Item?.status, "revealed");
  assert.deepEqual(items.slice(1).map((t) => t.Update?.Key?.SK), ["STANDING#u-a", "STANDING#u-b", "STANDING#u-c"]);
  assert.ok(items.slice(1).every((t) => /if_not_exists/.test(t.Update?.UpdateExpression ?? "")), "in-place increments, like addStandingRecord");
  assert.equal(table.get("LEAGUE#lg-1|ROUND#0001")?.status, "revealed");
  assert.deepEqual(storedRecords(table), { "u-a": "1-0-0", "u-b": "0-1-0", "u-c": "0-0-1" });

  // The loser of a race: the claim fails, the whole transaction is cancelled, nothing banks twice.
  assert.equal(await repo.revealRoundOnce(claimed, recs), false);
  assert.deepEqual(storedRecords(table), { "u-a": "1-0-0", "u-b": "0-1-0", "u-c": "0-0-1" });

  // A failure that isn't the claim (throttling; a transaction conflict is
  // sent again — see the conflict tests) propagates and leaves NOTHING
  // written: the round stays in voting, ready to retry.
  const flaky = fakeRepo();
  await flaky.repo.createRound(voting);
  const realSend = (flaky.repo as unknown as { doc: { send: (c: unknown) => Promise<unknown> } }).doc.send;
  Object.assign(flaky.repo, {
    doc: {
      send: async (c: unknown) => {
        if (c instanceof TransactWriteCommand) {
          throw Object.assign(new Error("Transaction cancelled"), {
            name: "TransactionCanceledException",
            CancellationReasons: [{ Code: "None" }, { Code: "ThrottlingError" }],
          });
        }
        return realSend(c);
      },
    },
  });
  await assert.rejects(flaky.repo.revealRoundOnce(claimed, recs), /cancelled/);
  assert.equal(flaky.table.get("LEAGUE#lg-1|ROUND#0001")?.status, "voting");
  assert.deepEqual(storedRecords(flaky.table), {});

  // A bad increment is refused before anything is sent.
  const strict = fakeRepo();
  await strict.repo.createRound(voting);
  strict.sent.length = 0;
  await assert.rejects(strict.repo.revealRoundOnce(claimed, [{ userId: "u-a", delta: { wins: Number.NaN } }]), /integer/);
  assert.equal(strict.sent.length, 0);
});

test("revealRoundOnce: one entry per player (repeats summed — a transaction can't touch a row twice); past DynamoDB's 100-item cap it claims first, then banks row by row", async () => {
  const { repo, table, sent } = fakeRepo();
  const voting: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" };
  await repo.createRound(voting);
  assert.equal(
    await repo.revealRoundOnce({ ...voting, status: "revealed" }, [
      { userId: "u-a", delta: { wins: 1 } },
      { userId: "u-a", delta: { draws: 1 } },
    ]),
    true,
  );
  assert.deepEqual(storedRecords(table), { "u-a": "1-0-1" });

  // 99 rows + the round = 100 items: still one transaction.
  const players = (n: number) => Array.from({ length: n }, (_, i) => ({ userId: `u-${i}`, delta: { wins: 1 } }));
  await repo.createRound({ ...voting, id: "lg-1~0002", index: 2 });
  sent.length = 0;
  assert.equal(await repo.revealRoundOnce({ ...voting, id: "lg-1~0002", index: 2, status: "revealed" }, players(99)), true);
  assert.deepEqual(sent.map((c) => (c as object).constructor.name), ["TransactWriteCommand"]);

  // 100 rows: the conditional round put, then one UpdateItem per row.
  await repo.createRound({ ...voting, id: "lg-1~0003", index: 3 });
  sent.length = 0;
  assert.equal(await repo.revealRoundOnce({ ...voting, id: "lg-1~0003", index: 3, status: "revealed" }, players(100)), true);
  assert.ok(sent[0] instanceof PutCommand);
  assert.equal(sent.length, 101);
  assert.ok(sent.slice(1).every((c) => c instanceof UpdateCommand));
  assert.equal(storedRecords(table)["u-99"], "1-0-0");
  assert.equal(storedRecords(table)["u-0"], "2-0-0", "rounds 2 and 3 each banked once");
  // …and a refused claim there banks nothing either.
  sent.length = 0;
  assert.equal(await repo.revealRoundOnce({ ...voting, id: "lg-1~0003", index: 3, status: "revealed" }, players(100)), false);
  assert.equal(sent.length, 1);
});

// ---- Rounds: the once-only standard reveal (BUG-04) ----

type Send = (c: unknown) => Promise<unknown>;

/** Put `hook` in front of a fake repo's document client: it sees every
 *  command first, with the fake's own `send` to pass it on to. */
function intercept(fake: ReturnType<typeof fakeRepo>, hook: (cmd: unknown, real: Send) => Promise<unknown>): void {
  const real = (fake.repo as unknown as { doc: { send: Send } }).doc.send;
  Object.assign(fake.repo, { doc: { send: (c: unknown) => hook(c, real) } });
}

/** A TransactWriteItems cancellation, one reason code per item — what the SDK
 *  throws (writing nothing). */
function cancelled(codes: string[]): Error {
  return Object.assign(new Error(`Transaction cancelled, please refer cancellation reasons for specific reasons [${codes.join(", ")}]`), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
}

/** Each STANDING# row's points in the fake table, by user. */
function storedPoints(table: Map<string, Item>): Record<string, number> {
  return Object.fromEntries(
    [...table.values()]
      .filter((it) => String(it.SK).startsWith("STANDING#"))
      .map((it) => [it.userId as string, it.points as number]),
  );
}

/** The UpdateItem input addStandingPoints sends for this increment. */
async function addStandingPointsInput(leagueId: string, userId: string, delta: number): Promise<unknown> {
  const { repo, sent } = fakeRepo();
  await repo.addStandingPoints(leagueId, userId, delta);
  return (sent[0] as UpdateCommand).input;
}

test("revealPointsRoundOnce: ONE TransactWriteItems — the conditional round put plus one in-place points increment per player (a submitter's results summed: a transaction can't touch a row twice) — so the claim and the banking land together or not at all", async () => {
  const { repo, table, sent } = fakeRepo();
  const voting: Round = {
    id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting",
    voteDeadline: "2026-11-09T00:00:00.000Z", playlistUrl: "https://example.com/p",
  };
  await repo.createRound(voting);
  await repo.addStandingPoints("lg-1", "u-a", 7); // an existing row (joined earlier)
  const points = [
    { userId: "u-a", delta: 10 },
    { userId: "u-b", delta: 5 },
    { userId: "u-a", delta: 5 }, // u-a's second song (submissionsPerPlayer 2)
    { userId: "u-c", delta: -3 }, // anti-votes: a negative total banks too
  ];
  const claimed: Round = { ...voting, status: "revealed" };

  sent.length = 0;
  assert.equal(await repo.revealPointsRoundOnce(claimed, points), true);
  assert.equal(sent.length, 1, "one request");
  const tx = sent[0] as TransactWriteCommand;
  assert.ok(tx instanceof TransactWriteCommand);
  const items = tx.input.TransactItems!;
  assert.equal(items.length, 4, "the round + three distinct players");
  assert.match(items[0]!.Put?.ConditionExpression ?? "", /attribute_exists\(PK\) AND #status <> :revealed AND #status <> :complete/);
  assert.equal(items[0]!.Put?.Item?.status, "revealed");
  assert.deepEqual(items.slice(1).map((t) => t.Update?.Key?.SK), ["STANDING#u-a", "STANDING#u-b", "STANDING#u-c"]);
  // Each row's increment is exactly addStandingPoints' UpdateItem for the player's sum.
  assert.deepEqual(items[1]!.Update, await addStandingPointsInput("lg-1", "u-a", 15));
  assert.deepEqual(items[2]!.Update, await addStandingPointsInput("lg-1", "u-b", 5));
  assert.deepEqual(items[3]!.Update, await addStandingPointsInput("lg-1", "u-c", -3));
  assert.deepEqual(storedPoints(table), { "u-a": 22, "u-b": 5, "u-c": -3 });
  // The round item is exactly the round it was given — here just revealed (no
  // W/L/D, no pin; the reveal handler adds `pointsTally`, see the BUG-18 test).
  assert.deepEqual(JSON.parse(JSON.stringify(await repo.getRound(voting.id))), claimed);
  assert.equal(table.get("LEAGUE#lg-1|STANDING#u-b")?.wins, undefined);

  // The loser of a race: the claim fails, the whole transaction is cancelled, nothing banks twice.
  assert.equal(await repo.revealPointsRoundOnce(claimed, points), false);
  assert.deepEqual(storedPoints(table), { "u-a": 22, "u-b": 5, "u-c": -3 });

  // A failure that isn't the claim (nor a transaction conflict, sent again —
  // see the conflict test below) propagates and leaves NOTHING written.
  const flaky = fakeRepo();
  await flaky.repo.createRound(voting);
  let attempts = 0;
  intercept(flaky, async (c, real) => {
    if (c instanceof TransactWriteCommand) {
      attempts++;
      throw cancelled(["None", "ThrottlingError", "None", "None"]);
    }
    return real(c);
  });
  await assert.rejects(flaky.repo.revealPointsRoundOnce(claimed, points), /cancelled/);
  assert.equal(attempts, 1, "not retried");
  assert.equal(flaky.table.get("LEAGUE#lg-1|ROUND#0001")?.status, "voting");
  assert.deepEqual(storedPoints(flaky.table), {});

  // A bad increment is refused before anything is sent.
  const strict = fakeRepo();
  await strict.repo.createRound(voting);
  strict.sent.length = 0;
  await assert.rejects(strict.repo.revealPointsRoundOnce(claimed, [{ userId: "u-a", delta: 2.5 }]), /integer/);
  assert.equal(strict.sent.length, 0);

  // Nothing to bank (every result scored 0): just the conditional round put.
  const quiet = fakeRepo();
  await quiet.repo.createRound(voting);
  quiet.sent.length = 0;
  assert.equal(await quiet.repo.revealPointsRoundOnce(claimed, []), true);
  assert.equal(quiet.sent.length, 1);
  assert.ok(quiet.sent[0] instanceof PutCommand);
  assert.match((quiet.sent[0] as PutCommand).input.ConditionExpression ?? "", /#status <> :revealed AND #status <> :complete/);
  assert.equal(await quiet.repo.revealPointsRoundOnce(claimed), false, "already revealed: refused");
  assert.equal(quiet.table.get("LEAGUE#lg-1|ROUND#0001")?.status, "revealed");
});

test("revealPointsRoundOnce: the 99-row cap counts distinct players — 99 players with two results each still fit one transaction; 100 claim first, then one addStandingPoints UpdateItem per player; a refused claim there banks nothing", async () => {
  const { repo, table, sent } = fakeRepo();
  const voting: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" };
  const players = (n: number, songs: number) =>
    Array.from({ length: songs }, () => Array.from({ length: n }, (_, i) => ({ userId: `u-${i}`, delta: 2 }))).flat();

  // 99 players × 2 results = 198 entries → 99 rows + the round = 100 items: one transaction.
  await repo.createRound(voting);
  sent.length = 0;
  assert.equal(await repo.revealPointsRoundOnce({ ...voting, status: "revealed" }, players(99, 2)), true);
  assert.deepEqual(sent.map((c) => (c as object).constructor.name), ["TransactWriteCommand"]);
  assert.equal((sent[0] as TransactWriteCommand).input.TransactItems!.length, 100);
  assert.equal(storedPoints(table)["u-98"], 4);

  // 100 players: the conditional round put, then one UpdateItem per player.
  await repo.createRound({ ...voting, id: "lg-1~0002", index: 2 });
  sent.length = 0;
  assert.equal(await repo.revealPointsRoundOnce({ ...voting, id: "lg-1~0002", index: 2, status: "revealed" }, players(100, 2)), true);
  assert.ok(sent[0] instanceof PutCommand);
  assert.match((sent[0] as PutCommand).input.ConditionExpression ?? "", /#status <> :revealed AND #status <> :complete/);
  assert.equal(sent.length, 101);
  assert.ok(sent.slice(1).every((c) => c instanceof UpdateCommand));
  assert.deepEqual((sent[1] as UpdateCommand).input, await addStandingPointsInput("lg-1", "u-0", 4));
  assert.equal(storedPoints(table)["u-99"], 4);
  assert.equal(storedPoints(table)["u-0"], 8, "rounds 1 and 2 each banked once");
  // …and a refused claim there banks nothing either.
  sent.length = 0;
  assert.equal(await repo.revealPointsRoundOnce({ ...voting, id: "lg-1~0002", index: 2, status: "revealed" }, players(100, 2)), false);
  assert.equal(sent.length, 1);
  assert.equal(storedPoints(table)["u-0"], 8);
});

test("revealPointsRoundOnce pins the standard tally (BUG-18): `pointsTally` rides on the conditional round put — in the transaction, the bare claim and the 100+-player fallback — and getRound / getRoundsForLeague read it back; a theme edit keeps it, a stale copy can't drop it; an unpinned round reads back with no pointsTally key", async () => {
  const { repo, table, sent } = fakeRepo();
  const voting: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" };
  await repo.createRound(voting);
  // Unpinned rounds (any unrevealed one, every H2H round, a standard round revealed before the pin) read back without the key.
  assert.equal("pointsTally" in table.get("LEAGUE#lg-1|ROUND#0001")!, false);
  assert.equal("pointsTally" in (await repo.getRound(voting.id))!, false);
  assert.equal("pointsTally" in (await repo.getRoundsForLeague("lg-1"))[0]!, false);

  const pointsTally = [
    { submissionId: "sub-a", pointsFor: 10, pointsAgainst: 2, distinctVoters: 2 },
    { submissionId: "sub-b", pointsFor: 0, pointsAgainst: 0, distinctVoters: 0 },
  ];
  sent.length = 0;
  assert.equal(await repo.revealPointsRoundOnce({ ...voting, status: "revealed", pointsTally }, [{ userId: "u-a", delta: 8 }]), true);
  assert.equal(sent.length, 1);
  const tx = sent[0] as TransactWriteCommand;
  assert.ok(tx instanceof TransactWriteCommand);
  const claim = tx.input.TransactItems![0]!.Put!;
  assert.match(claim.ConditionExpression ?? "", /attribute_exists\(PK\) AND #status <> :revealed AND #status <> :complete/);
  assert.deepEqual(claim.Item?.pointsTally, pointsTally, "pinned in the claim itself");
  assert.deepEqual(table.get("LEAGUE#lg-1|ROUND#0001")?.pointsTally, pointsTally);
  assert.deepEqual((await repo.getRound(voting.id))?.pointsTally, pointsTally);
  assert.deepEqual((await repo.getRound(voting.id, { consistent: true }))?.pointsTally, pointsTally);
  assert.deepEqual((await repo.getRoundsForLeague("lg-1"))[0]?.pointsTally, pointsTally);
  assert.equal("h2hTally" in (await repo.getRound(voting.id))!, false);

  // A stale "voting" copy (no pin) can't un-reveal the round or drop the pin…
  assert.equal(await repo.updateRoundUnlessSettled({ ...voting, theme: "Stale" }), false);
  assert.equal(await repo.revealPointsRoundOnce({ ...voting, status: "revealed", pointsTally: [] }, [{ userId: "u-a", delta: 1 }]), false);
  assert.deepEqual(table.get("LEAGUE#lg-1|ROUND#0001")?.pointsTally, pointsTally);
  // …and an ordinary write of the revealed round (an owner's theme fix) keeps it.
  await repo.updateRound({ ...(await repo.getRound(voting.id))!, theme: "Renamed" });
  assert.deepEqual(JSON.parse(JSON.stringify(await repo.getRound(voting.id))), { ...voting, status: "revealed", theme: "Renamed", pointsTally });

  // Nothing to bank: the bare conditional PutItem pins it too; an empty pin round-trips as an empty list.
  await repo.createRound({ ...voting, id: "lg-1~0002", index: 2 });
  sent.length = 0;
  assert.equal(await repo.revealPointsRoundOnce({ ...voting, id: "lg-1~0002", index: 2, status: "revealed", pointsTally: [] }), true);
  assert.ok(sent[0] instanceof PutCommand);
  assert.deepEqual((sent[0] as PutCommand).input.Item?.pointsTally, []);
  assert.deepEqual((await repo.getRound("lg-1~0002"))?.pointsTally, []);

  // Past the 99-row cap: the claim (conditional PutItem, pin included) goes first.
  await repo.createRound({ ...voting, id: "lg-1~0003", index: 3 });
  const players = Array.from({ length: 100 }, (_, i) => ({ userId: `u-${i}`, delta: 1 }));
  sent.length = 0;
  assert.equal(await repo.revealPointsRoundOnce({ ...voting, id: "lg-1~0003", index: 3, status: "revealed", pointsTally }, players), true);
  assert.ok(sent[0] instanceof PutCommand);
  assert.deepEqual((sent[0] as PutCommand).input.Item?.pointsTally, pointsTally);
  assert.deepEqual((await repo.getRound("lg-1~0003"))?.pointsTally, pointsTally);

  // A non-list attribute (hand-edited data) reads back as no pin, as h2hTally does.
  table.set("LEAGUE#lg-1|ROUND#0004", { ...table.get("LEAGUE#lg-1|ROUND#0001")!, SK: "ROUND#0004", roundId: "lg-1~0004", index: 4, pointsTally: "oops" });
  assert.equal("pointsTally" in (await repo.getRound("lg-1~0004"))!, false);
});

test("updateRoundUnlessSettled: the same conditional PutItem as the claim — lands on an unsettled round, refused (writing nothing) on a settled or missing one", async () => {
  const { repo, table, sent } = fakeRepo();
  const previewing: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "previewing" };
  await repo.createRound(previewing);
  sent.length = 0;
  assert.equal(await repo.updateRoundUnlessSettled({ ...previewing, status: "voting" }), true);
  const put = sent[0] as PutCommand;
  assert.ok(put instanceof PutCommand);
  assert.match(put.input.ConditionExpression ?? "", /attribute_exists\(PK\) AND #status <> :revealed AND #status <> :complete/);
  assert.equal(table.get("LEAGUE#lg-1|ROUND#0001")?.status, "voting");

  await repo.revealRoundOnce({ ...previewing, status: "revealed", h2hDeparted: ["u-x"] });
  // A stale "voting" copy can't un-reveal the round or drop its pins.
  assert.equal(await repo.updateRoundUnlessSettled({ ...previewing, status: "voting", theme: "Stale" }), false);
  assert.deepEqual(
    [table.get("LEAGUE#lg-1|ROUND#0001")?.status, table.get("LEAGUE#lg-1|ROUND#0001")?.h2hDeparted],
    ["revealed", ["u-x"]],
  );
  assert.equal(await repo.updateRoundUnlessSettled({ ...previewing, id: "lg-1~0009", index: 9 }), false);
  assert.equal(table.has("LEAGUE#lg-1|ROUND#0009"), false);
});

test("getRound({ consistent: true }) is a strongly consistent GetItem; the default read is unchanged", async () => {
  const { repo, sent } = fakeRepo();
  await repo.createRound({ id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" });
  sent.length = 0;
  await repo.getRound("lg-1~0001");
  await repo.getRound("lg-1~0001", { consistent: true });
  const [plain, strong] = sent as [GetCommand, GetCommand];
  assert.equal("ConsistentRead" in plain.input, false);
  assert.equal(strong.input.ConsistentRead, true);
});

// ---- Rounds: transaction conflicts on the settle-guarded writes (BUG-04) ----

/** Model DynamoDB's transaction-conflict rule on a fake repo: a
 *  TransactWriteItems holds its items for `holdMs` while in flight (its
 *  conditions are checked as it commits); another TransactWriteItems touching
 *  one of them is cancelled with `TransactionConflict` on that item, and a
 *  single-item write to one fails with TransactionConflictException — both
 *  writing nothing. Every attempt is logged in `attempts`. */
function withInFlightTransactions(fake: ReturnType<typeof fakeRepo>, holdMs = 5): { attempts: string[] } {
  const held = new Set<string>();
  const attempts: string[] = [];
  const keyOf = (k: { PK?: unknown; SK?: unknown } | undefined) => `${String(k?.PK)}|${String(k?.SK)}`;
  intercept(fake, async (c, real) => {
    if (c instanceof TransactWriteCommand) {
      const keys = (c.input.TransactItems ?? []).map((t) => keyOf(t.Put ? t.Put.Item : (t.Update ?? t.ConditionCheck)?.Key));
      if (keys.some((k) => held.has(k))) {
        attempts.push("tx:conflict");
        throw cancelled(keys.map((k) => (held.has(k) ? "TransactionConflict" : "None")));
      }
      attempts.push("tx");
      keys.forEach((k) => held.add(k));
      try {
        await new Promise((resolve) => setTimeout(resolve, holdMs));
        return await real(c);
      } finally {
        keys.forEach((k) => held.delete(k));
      }
    }
    if (c instanceof PutCommand || c instanceof UpdateCommand) {
      const k = keyOf(c instanceof PutCommand ? c.input.Item : c.input.Key);
      if (held.has(k)) {
        attempts.push("write:conflict");
        throw Object.assign(new Error("Transaction is ongoing for the item"), { name: "TransactionConflictException" });
      }
      attempts.push("write");
    }
    return real(c);
  });
  return { attempts };
}

test("isTransactionConflict: only a refusal for an in-flight transaction — TransactionConflictException, or a cancellation whose only reason is TransactionConflict", () => {
  const named = (name: string) => Object.assign(new Error(name), { name });
  assert.equal(isTransactionConflict(named("TransactionConflictException")), true);
  assert.equal(isTransactionConflict(cancelled(["TransactionConflict"])), true);
  assert.equal(isTransactionConflict(cancelled(["None", "TransactionConflict", "None"])), true);
  assert.equal(isTransactionConflict(cancelled(["TransactionConflict", "TransactionConflict"])), true);
  // A refused claim is a lost race, not a conflict — even alongside one.
  assert.equal(isTransactionConflict(cancelled(["ConditionalCheckFailed", "None"])), false);
  assert.equal(isTransactionConflict(cancelled(["ConditionalCheckFailed", "TransactionConflict"])), false);
  assert.equal(isTransactionConflict(cancelled(["None", "ThrottlingError"])), false);
  assert.equal(isTransactionConflict(cancelled(["None", "None"])), false);
  assert.equal(isTransactionConflict(named("ConditionalCheckFailedException")), false);
  assert.equal(isTransactionConflict(named("ProvisionedThroughputExceededException")), false);
  assert.equal(isTransactionConflict(named("TransactionCanceledException")), false, "no reasons given");
  assert.equal(isTransactionConflict(null), false);
  assert.equal(isTransactionConflict(undefined), false);
});

test("retryOnTransactionConflict: sends a conflicted write again after a growing jittered pause, at most 3 more times; anything else is thrown at once", async () => {
  const pauses: number[] = [];
  const pause = async (ms: number) => { pauses.push(ms); };
  const conflict = () => cancelled(["TransactionConflict", "None"]);

  // Clears on the third attempt: its result comes back.
  let calls = 0;
  assert.equal(await retryOnTransactionConflict(async () => { if (++calls < 3) throw conflict(); return "landed"; }, pause), "landed");
  assert.equal(calls, 3);
  assert.equal(pauses.length, 2);
  assert.ok(pauses[0]! >= 12 && pauses[0]! <= 38, `first pause ~25ms ±50%, got ${pauses[0]}`);
  assert.ok(pauses[1]! >= 25 && pauses[1]! <= 75, `second pause ~50ms ±50%, got ${pauses[1]}`);

  // Never clears: 1 + 3 attempts, then the conflict itself is thrown.
  calls = 0;
  pauses.length = 0;
  await assert.rejects(retryOnTransactionConflict(async () => { calls++; throw conflict(); }, pause), /TransactionConflict/);
  assert.equal(calls, 4);
  assert.equal(pauses.length, 3);
  assert.ok(pauses[2]! >= 50 && pauses[2]! <= 150, `third pause ~100ms ±50%, got ${pauses[2]}`);

  // A refused claim, throttling, a validation error: not retried.
  for (const err of [cancelled(["ConditionalCheckFailed", "None"]), cancelled(["None", "ThrottlingError"]), Object.assign(new Error("bad"), { name: "ValidationException" })]) {
    calls = 0;
    pauses.length = 0;
    await assert.rejects(retryOnTransactionConflict(async () => { calls++; throw err; }, pause), (e) => e === err);
    assert.deepEqual([calls, pauses.length], [1, 0]);
  }
});

test("two reveals of one round whose transactions overlap: the later one, cancelled with TransactionConflict, is sent again and loses the claim cleanly (false, not an error) — banked once, either format", async () => {
  // Standard: the last two ballots cast at once, each request revealing.
  const std = fakeRepo();
  const voting: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" };
  await std.repo.createRound(voting);
  const { attempts } = withInFlightTransactions(std);
  const claimed: Round = { ...voting, status: "revealed" };
  const points = [{ userId: "u-a", delta: 5 }, { userId: "u-b", delta: 5 }];
  const outcomes = await Promise.all([std.repo.revealPointsRoundOnce(claimed, points), std.repo.revealPointsRoundOnce(claimed, points)]);
  assert.deepEqual([...outcomes].sort(), [false, true], "one wins, the other loses the claim — neither throws");
  assert.deepEqual(attempts, ["tx", "tx:conflict", "tx"], "the conflicted transaction was sent again");
  assert.equal(std.table.get("LEAGUE#lg-1|ROUND#0001")?.status, "revealed");
  assert.deepEqual(storedPoints(std.table), { "u-a": 5, "u-b": 5 }, "banked once");

  // Head-to-head shares the claim (claimAndBank): the same.
  const h2h = fakeRepo();
  await h2h.repo.createRound(voting);
  const h2hLog = withInFlightTransactions(h2h);
  const recs = [{ userId: "u-a", delta: { wins: 1 } }, { userId: "u-b", delta: { losses: 1 } }];
  const h2hClaimed: Round = { ...claimed, h2hDeparted: [], h2hTally: [] };
  const h2hOutcomes = await Promise.all([h2h.repo.revealRoundOnce(h2hClaimed, recs), h2h.repo.revealRoundOnce(h2hClaimed, recs)]);
  assert.deepEqual([...h2hOutcomes].sort(), [false, true]);
  assert.deepEqual(h2hLog.attempts, ["tx", "tx:conflict", "tx"]);
  assert.deepEqual(storedRecords(h2h.table), { "u-a": "1-0-0", "u-b": "0-1-0" });

  // Two different rounds revealed at once, banking the same players: the
  // conflict is on the standing rows; the retry lands — both bank, once each.
  const two = fakeRepo();
  await two.repo.createRound(voting);
  await two.repo.createRound({ ...voting, id: "lg-1~0002", index: 2 });
  const twoLog = withInFlightTransactions(two);
  const both = await Promise.all([
    two.repo.revealPointsRoundOnce(claimed, points),
    two.repo.revealPointsRoundOnce({ ...claimed, id: "lg-1~0002", index: 2 }, points),
  ]);
  assert.deepEqual(both, [true, true]);
  assert.deepEqual(twoLog.attempts, ["tx", "tx:conflict", "tx"]);
  assert.deepEqual(storedPoints(two.table), { "u-a": 10, "u-b": 10 });

  // A timed advance's settle-guarded write landing while a reveal's
  // transaction holds the round: TransactionConflictException, sent again,
  // then refused by its condition (false) — the round stays revealed.
  const adv = fakeRepo();
  await adv.repo.createRound(voting);
  const advLog = withInFlightTransactions(adv);
  const [revealed, staleWrite] = await Promise.all([
    adv.repo.revealPointsRoundOnce(claimed, points),
    adv.repo.updateRoundUnlessSettled({ ...voting, theme: "Stale copy" }),
  ]);
  assert.deepEqual([revealed, staleWrite], [true, false]);
  assert.deepEqual(advLog.attempts, ["tx", "write:conflict", "write"]);
  assert.deepEqual([adv.table.get("LEAGUE#lg-1|ROUND#0001")?.status, adv.table.get("LEAGUE#lg-1|ROUND#0001")?.theme], ["revealed", "Openers"]);
});

test("a transaction conflict that outlasts the retries propagates with nothing written; a refused claim alongside a conflict is a clean loss, not retried; the 100+-player fallback's row writes are retried too", async () => {
  const voting: Round = { id: "lg-1~0001", leagueId: "lg-1", index: 1, theme: "Openers", status: "voting" };
  const claimed: Round = { ...voting, status: "revealed" };
  const points = [{ userId: "u-a", delta: 5 }];

  // Never clears (≈175 ms of real backoff): 1 + 3 transactions, then the error.
  const stuck = fakeRepo();
  await stuck.repo.createRound(voting);
  let attempts = 0;
  intercept(stuck, async (c, real) => {
    if (c instanceof TransactWriteCommand) { attempts++; throw cancelled(["TransactionConflict", "None"]); }
    return real(c);
  });
  await assert.rejects(stuck.repo.revealPointsRoundOnce(claimed, points), /TransactionConflict/);
  assert.equal(attempts, 4);
  assert.equal(stuck.table.get("LEAGUE#lg-1|ROUND#0001")?.status, "voting", "nothing written: still revealable");
  assert.deepEqual(storedPoints(stuck.table), {});

  // The same for the settle-guarded PutItem.
  const stuckPut = fakeRepo();
  await stuckPut.repo.createRound(voting);
  attempts = 0;
  intercept(stuckPut, async (c, real) => {
    if (c instanceof PutCommand) { attempts++; throw Object.assign(new Error("Transaction is ongoing for the item"), { name: "TransactionConflictException" }); }
    return real(c);
  });
  await assert.rejects(stuckPut.repo.updateRoundUnlessSettled({ ...voting, theme: "Edit" }), /ongoing/);
  assert.equal(attempts, 4);
  assert.equal(stuckPut.table.get("LEAGUE#lg-1|ROUND#0001")?.theme, "Openers");

  // Item 0's claim refused (whatever else conflicted): false at once.
  const lost = fakeRepo();
  await lost.repo.createRound(voting);
  attempts = 0;
  intercept(lost, async (c, real) => {
    if (c instanceof TransactWriteCommand) { attempts++; throw cancelled(["ConditionalCheckFailed", "TransactionConflict"]); }
    return real(c);
  });
  assert.equal(await lost.repo.revealPointsRoundOnce(claimed, points), false);
  assert.equal(attempts, 1);

  // Past the cap: the claim, then one UpdateItem per player — one refused for
  // a conflict (another round's transaction on that row) is sent again, so
  // every row still banks exactly once.
  const big = fakeRepo();
  await big.repo.createRound(voting);
  let refusedOnce = false;
  intercept(big, async (c, real) => {
    if (c instanceof UpdateCommand && c.input.Key?.SK === "STANDING#u-42" && !refusedOnce) {
      refusedOnce = true;
      throw Object.assign(new Error("Transaction is ongoing for the item"), { name: "TransactionConflictException" });
    }
    return real(c);
  });
  const many = Array.from({ length: 100 }, (_, i) => ({ userId: `u-${i}`, delta: 3 }));
  assert.equal(await big.repo.revealPointsRoundOnce(claimed, many), true);
  assert.ok(refusedOnce);
  const banked = storedPoints(big.table);
  assert.equal(Object.keys(banked).length, 100);
  assert.ok(Object.values(banked).every((p) => p === 3), "each row once");
});

// ---- the rematch pointer (BUG-13) ----

test("setRematchPointer: one write-once conditional UpdateItem on META; getLeague reads the pointer back", async () => {
  const { repo, table, sent } = fakeRepo();
  await repo.createLeague(league({ id: "old" }));
  sent.length = 0;

  assert.equal(await repo.setRematchPointer("old", "lg-new-1"), true);
  assert.equal(sent.length, 1);
  const update = sent[0] as UpdateCommand;
  assert.ok(update instanceof UpdateCommand);
  assert.deepEqual(update.input.Key, { PK: "LEAGUE#old", SK: "META" });
  assert.equal(update.input.UpdateExpression, "SET rematchLeagueId = :r");
  assert.equal(update.input.ConditionExpression, "attribute_exists(PK) AND attribute_not_exists(rematchLeagueId)");
  assert.deepEqual(update.input.ExpressionAttributeValues, { ":r": "lg-new-1" }); // no :stale left dangling
  const meta = table.get("LEAGUE#old|META")!;
  assert.equal(meta.rematchLeagueId, "lg-new-1");
  assert.equal(meta.name, "League"); // the rest of META untouched
  assert.equal((await repo.getLeague("old"))?.rematchLeagueId, "lg-new-1");

  // A second claim (a concurrent rematch that lost) is refused and writes nothing.
  assert.equal(await repo.setRematchPointer("old", "lg-new-2"), false);
  assert.equal(table.get("LEAGUE#old|META")?.rematchLeagueId, "lg-new-1");
});

test("setRematchPointer with replacesStale lands over exactly that pointer (or none) and never over another", async () => {
  const { repo, table, sent } = fakeRepo();
  await repo.createLeague(league({ id: "old" }));
  const pointer = () => table.get("LEAGUE#old|META")?.rematchLeagueId;

  assert.equal(await repo.setRematchPointer("old", "lg-a", "lg-gone"), true, "no pointer at all: lands");
  assert.equal(pointer(), "lg-a");
  assert.equal(await repo.setRematchPointer("old", "lg-b", "lg-gone"), false, "a pointer it didn't name: refused");
  assert.equal(pointer(), "lg-a");

  sent.length = 0;
  assert.equal(await repo.setRematchPointer("old", "lg-b", "lg-a"), true, "over the stale one it named: lands");
  const update = sent[0] as UpdateCommand;
  assert.equal(
    update.input.ConditionExpression,
    "attribute_exists(PK) AND (attribute_not_exists(rematchLeagueId) OR rematchLeagueId = :stale)",
  );
  assert.deepEqual(update.input.ExpressionAttributeValues, { ":r": "lg-b", ":stale": "lg-a" });
  assert.equal(pointer(), "lg-b");
  assert.equal(await repo.setRematchPointer("old", "lg-c", "lg-a"), false, "that stale id is no longer there");
  assert.equal(pointer(), "lg-b");
});

test("setRematchPointer on a missing league writes no phantom META and returns false; other errors propagate", async () => {
  const { repo, table } = fakeRepo();
  assert.equal(await repo.setRematchPointer("gone", "lg-new"), false);
  assert.equal(await repo.setRematchPointer("gone", "lg-new", "lg-old"), false);
  assert.equal(table.has("LEAGUE#gone|META"), false);

  const boom = fakeRepo();
  Object.assign(boom.repo, {
    doc: { send: async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); } },
  });
  await assert.rejects(boom.repo.setRematchPointer("old", "lg-new"), /throttled/);
});

test("rematchLeagueId round-trips through createLeague/getLeague; a league without one reads back with no key at all", async () => {
  const { repo, table } = fakeRepo();
  await repo.createLeague(league({ id: "pointed", rematchLeagueId: "lg-next" }));
  assert.equal(table.get("LEAGUE#pointed|META")?.rematchLeagueId, "lg-next");
  assert.equal((await repo.getLeague("pointed"))?.rematchLeagueId, "lg-next");

  await repo.createLeague(league({ id: "plain" }));
  assert.equal("rematchLeagueId" in table.get("LEAGUE#plain|META")!, false);
  const plain = (await repo.getLeague("plain"))!;
  assert.equal("rematchLeagueId" in plain, false); // additive: exactly the League it was before
  assert.equal("rematchLeagueId" in JSON.parse(JSON.stringify(plain)), false);
  table.get("LEAGUE#plain|META")!.rematchLeagueId = 42; // junk is not a pointer
  assert.equal("rematchLeagueId" in (await repo.getLeague("plain"))!, false);
});

test("deleteLeague({ consistent: true }) finds what it deletes with strongly consistent Queries; the default delete is unchanged", async () => {
  for (const consistent of [true, false]) {
    const { repo, table, sent } = fakeRepo();
    await repo.createLeague(league({ id: "x", memberIds: ["u-owner", "u-2"] }));
    await repo.putInvite("DXL-AAAAAA", "x");
    await repo.addStandingPoints("x", "u-2", 3);
    await repo.createRound({ id: "x~0001", leagueId: "x", index: 1, theme: "One", status: "voting" });
    await repo.putBallot({ roundId: "x~0001", voterId: "u-2", allocations: {}, castAt: "2026-01-01T00:00:00Z" });
    sent.length = 0;

    await repo.deleteLeague("x", consistent ? { consistent: true } : undefined);
    assert.deepEqual([...table.keys()], [], "the cascade removed every item");
    const queries = sent.filter((c): c is QueryCommand => c instanceof QueryCommand);
    assert.equal(queries.length, 2); // the league partition + its one round's partition
    for (const q of queries) {
      if (consistent) assert.equal(q.input.ConsistentRead, true);
      else assert.equal("ConsistentRead" in q.input, false);
    }
  }
});

test("rematchLeague over DynamoRepository: concurrent requests leave ONE league (no orphaned items), the pointer names it, and an H2H clone carries no season secrets", async () => {
  for (const format of ["standard", "headToHead"] as const) {
    const { repo, table, sent } = fakeRepo();
    const deps = { repo, users: new MemoryUserDirectory() };
    const frozen = format === "headToHead" ? { h2hParticipants: ["u-2", "u-owner"], h2hSalt: "a".repeat(32) } : {};
    await repo.createLeague(league({ id: "old", name: "Szn 1", format, memberIds: ["u-owner", "u-2"], roundCount: 1, ...frozen }));
    await repo.putInvite("DXL-AAAAAA", "old");
    for (const id of ["u-owner", "u-2"]) await repo.addStandingPoints("old", id, 5);
    await repo.createRound({ id: "old~0001", leagueId: "old", index: 1, theme: "One", status: "revealed" });
    sent.length = 0;

    const results = await Promise.all([1, 2, 3].map(() => rematchLeague(deps, "u-owner", "old")));
    const winner = results[0]!;
    assert.deepEqual(results.map((r) => r.id), [winner.id, winner.id, winner.id], format);
    // The race really happened: all three wrote a league (create, then claim).
    const created = sent.filter((c) => c instanceof TransactWriteCommand && c.input.TransactItems?.some((t) => t.Put?.Item?.entity === "league"));
    assert.equal(created.length, 3);
    assert.equal(table.get("LEAGUE#old|META")?.rematchLeagueId, winner.id);

    // Only the old league's and the winner's items remain: every losing
    // request's META and MEMBER# rows were deleted, and none wrote an invite
    // or a standing row.
    const leagueIds = new Set([...table.values()].filter((it) => String(it.PK).startsWith("LEAGUE#")).map((it) => String(it.PK).slice(7)));
    assert.deepEqual([...leagueIds].sort(), ["old", winner.id].sort(), format);
    const invites = [...table.values()].filter((it) => it.entity === "invite").map((it) => it.leagueId);
    assert.deepEqual(invites.sort(), ["old", winner.id].sort());
    assert.deepEqual((await repo.getStandings(winner.id)).map((s) => [s.userId, s.points]), [["u-owner", 0], ["u-2", 0]]);

    const meta = table.get(`LEAGUE#${winner.id}|META`)!;
    assert.equal(meta.format, format);
    assert.equal("h2hParticipants" in meta, false);
    assert.equal("h2hSalt" in meta, false);
    assert.equal("rematchLeagueId" in meta, false);

    // And asking again returns it.
    assert.equal((await rematchLeague(deps, "u-owner", "old")).id, winner.id);
  }
});

test("banned songs: their own ROUND#<id>/BANNED item, kept out of the SUB# query; an empty list deletes it", async () => {
  const { repo, table } = fakeRepo();
  const track = { id: "t1", provider: "spotify" as const, providerTrackId: "sp1", title: "Wonderwall", artists: ["Oasis"] };
  await repo.setBannedTracks("r1", [track]);
  assert.deepEqual(table.get("ROUND#r1|BANNED")?.tracks, [track]);
  assert.deepEqual(await repo.getBannedTracks("r1"), [track]);
  assert.deepEqual(await repo.getSubmissionsForRound("r1"), []);

  await repo.setBannedTracks("r1", []);
  assert.equal(table.has("ROUND#r1|BANNED"), false);
  assert.deepEqual(await repo.getBannedTracks("r1"), []);
});
