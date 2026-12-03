import { expect, it } from "vitest";

import { parseEndfieldRoleCatalog } from "@/services/official/client/roleClient";

it("uses every Endfield group and merges duplicate roles before filling display fields", () => {
  const catalog = parseEndfieldRoleCatalog({
    list: [
      { appCode: "arknights", bindingList: [{ roles: [{ serverId: 9, roleId: "unrelated" }] }] },
      {
        appCode: "endfield",
        bindingList: [
          {
            roles: [
              { serverId: "1", roleId: " 0012 ", level: 5, serverName: "First Server" },
              { serverId: 2, roleId: "0012", nickname: "Other Server" },
            ],
            defaultRole: { serverId: 1, roleId: "0012", nickname: "Player", level: 9 },
          },
          { defaultRole: { serverId: "3", roleId: "default-only", serverType: "official" } },
        ],
      },
      {
        appCode: "endfield",
        bindingList: [
          {
            roles: [
              {
                serverId: 1,
                roleId: "0012",
                nickname: "Later Name",
                serverType: "new",
                serverName: "Later Server",
                level: 10,
              },
            ],
          },
        ],
      },
    ],
  });
  expect(catalog).toEqual({
    complete: true,
    roles: [
      {
        serverId: 1,
        roleId: "0012",
        nickname: "Player",
        level: 10,
        serverType: "new",
        serverName: "First Server",
        isDefault: true,
      },
      {
        serverId: 2,
        roleId: "0012",
        nickname: "Other Server",
        level: 0,
        serverType: "",
        serverName: "",
        isDefault: false,
      },
      {
        serverId: 3,
        roleId: "default-only",
        nickname: "Unknown",
        level: 0,
        serverType: "official",
        serverName: "",
        isDefault: true,
      },
    ],
  });
});

it("distinguishes a valid empty catalog from dropped entries and malformed structure", () => {
  expect(
    parseEndfieldRoleCatalog({ list: [{ appCode: "endfield", bindingList: [{ roles: [] }] }] }),
  ).toEqual({ complete: true, roles: [] });
  expect(parseEndfieldRoleCatalog({ list: [] })).toEqual({ complete: true, roles: [] });
  expect(parseEndfieldRoleCatalog({ list: [{ appCode: "endfield", bindingList: [] }] })).toEqual({
    complete: true,
    roles: [],
  });
  expect(parseEndfieldRoleCatalog({})).toEqual({ complete: false, roles: [] });
  expect(parseEndfieldRoleCatalog({ list: {} })).toEqual({ complete: false, roles: [] });
  expect(
    parseEndfieldRoleCatalog({
      list: [
        {
          appCode: "endfield",
          bindingList: [
            null,
            {
              roles: [
                { serverId: "2", roleId: "001", level: -1 },
                { serverId: 0, roleId: "zero" },
                { serverId: 1.5, roleId: "fraction" },
                { serverId: "9007199254740992", roleId: "unsafe" },
                { serverId: "0x1", roleId: "hex" },
                { serverId: " ", roleId: "blank-server" },
                { serverId: 1, roleId: " " },
                { serverId: 1, roleId: 123 },
                { serverId: 1, roleId: "x".repeat(129) },
              ],
              defaultRole: { serverId: -1, roleId: "bad-default" },
            },
          ],
        },
      ],
    }),
  ).toEqual({
    complete: false,
    roles: [
      {
        serverId: 2,
        roleId: "001",
        nickname: "Unknown",
        level: 0,
        serverType: "",
        serverName: "",
        isDefault: false,
      },
    ],
  });
});
