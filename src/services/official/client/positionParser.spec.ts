import { expect, it } from "vitest";

import {
  errorFromEnvelope,
  parseEndfieldPositionSocketError,
  parseEndfieldPositionSocketMessage,
  parseEndfieldSocketEnvelope,
  positionFromEnvelope,
} from "./positionParser";

const position = {
  pos: { x: 12.5, y: 0, z: -4 },
  levelId: "outpost",
  isOnline: true,
  mapId: "map01",
};

it("reads a binary provider envelope containing a serialized position payload", () => {
  const frame = new TextEncoder().encode(
    JSON.stringify({
      type: "1012",
      msgId: "push-1",
      data: {
        code: 0,
        data: JSON.stringify({
          position: {
            pos: { x: "12.5", z: "-4" },
            levelId: "outpost",
            isOnline: true,
            mapId: "map01",
          },
        }),
      },
    }),
  ).buffer;
  const envelope = parseEndfieldSocketEnvelope(frame);
  expect(envelope).toMatchObject({ type: 1012, msgId: "push-1" });
  expect(positionFromEnvelope(envelope)).toEqual(position);
  expect(errorFromEnvelope(envelope)).toBeNull();
  expect(parseEndfieldPositionSocketMessage(frame)).toEqual(position);
});

it("finds positions in other envelope types up to the depth limit", () => {
  const data = { body: [JSON.stringify(position)] };
  expect(positionFromEnvelope({ type: 4, data })).toEqual(position);
  expect(positionFromEnvelope({ type: 4, data: { payload: data } })).toBeNull();
  expect(positionFromEnvelope({ type: 1012, data: { payload: data } })).toEqual(position);
});

it.each([10001, " 10001 "])("recognizes nonzero provider error code %s", (code) => {
  const raw = JSON.stringify({ type: 1012, data: { code, message: "Rejected", data: "detail" } });
  const expected = { code: 10001, message: "Rejected", data: "detail" };
  const frame = parseEndfieldSocketEnvelope(raw);
  expect(errorFromEnvelope(frame)).toEqual(expected);
  expect(positionFromEnvelope(frame)).toBeNull();
  expect(parseEndfieldPositionSocketError(raw)).toEqual(expected);
});

it.each([0, "0", "", " ", "unavailable", "Infinity", null, true])(
  "ignores non-error provider code %s",
  (code) => {
    expect(errorFromEnvelope({ type: 1012, data: { code } })).toBeNull();
  },
);

it.each(["", "{", "null", "42", "[]"])("discarding malformed frame %j yields no data", (raw) => {
  const frame = parseEndfieldSocketEnvelope(raw);
  expect(frame).toBeNull();
  expect(positionFromEnvelope(frame)).toBeNull();
  expect(errorFromEnvelope(frame)).toBeNull();
});
