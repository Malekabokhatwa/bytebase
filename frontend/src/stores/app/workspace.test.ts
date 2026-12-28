import { create } from "@bufbuild/protobuf";
import { FieldMaskSchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ActuatorInfoSchema } from "@/types/proto-es/v1/actuator_service_pb";
import {
  AISettingSchema,
  Setting_SettingName,
  SettingSchema,
  SettingValueSchema,
} from "@/types/proto-es/v1/setting_service_pb";
import { WorkspaceSchema } from "@/types/proto-es/v1/workspace_service_pb";
import { createWorkspaceSlice } from "./workspace";

const mocks = vi.hoisted(() => ({
  updateSetting: vi.fn(),
  getSetting: vi.fn(),
  updateWorkspace: vi.fn(),
  getWorkspace: vi.fn(),
}));

vi.mock("@/api", () => ({
  settingServiceClientConnect: {
    updateSetting: mocks.updateSetting,
    getSetting: mocks.getSetting,
  },
  workspaceServiceClientConnect: {
    getWorkspace: mocks.getWorkspace,
    updateWorkspace: mocks.updateWorkspace,
  },
}));
vi.mock("@/stores/workspaceSwitchChannel", () => ({
  workspaceSwitchChannel: { addEventListener: vi.fn() },
}));

const createStore = () => {
  const state: Record<string, unknown> = {};
  const set = (updater: unknown) => {
    const patch =
      typeof updater === "function"
        ? (updater as (value: typeof state) => object)(state)
        : updater;
    Object.assign(state, patch);
  };
  Object.assign(
    state,
    createWorkspaceSlice(set as never, (() => state) as never, {} as never)
  );
  state.serverInfo = create(ActuatorInfoSchema, { aiEnabled: false });
  return state as ReturnType<typeof createWorkspaceSlice>;
};

const aiSetting = (enabled: boolean, sqlReviewEnabled = false) =>
  create(SettingSchema, {
    name: "settings/AI",
    value: create(SettingValueSchema, {
      value: {
        case: "ai",
        value: create(AISettingSchema, { enabled, sqlReviewEnabled }),
      },
    }),
  });

test("retains the normalized external URL when the actuator refresh fails", async () => {
  const store = createStore();
  store.fetchServerInfo = vi
    .fn()
    .mockRejectedValue(new Error("actuator unavailable"));
  mocks.updateSetting.mockResolvedValueOnce(
    create(SettingSchema, {
      name: "settings/WORKSPACE_PROFILE",
      value: {
        value: {
          case: "workspaceProfile",
          value: { externalUrl: "https://portal.example.com" },
        },
      },
    })
  );
  await store.updateWorkspaceProfile({
    payload: { externalUrl: "https://portal.example.com/" },
    updateMask: create(FieldMaskSchema, {
      paths: ["value.workspace_profile.external_url"],
    }),
    report: { byCaller: true },
  });
  expect(store.getWorkspaceProfile().externalUrl).toBe(
    "https://portal.example.com"
  );
  expect(store.fetchServerInfo).toHaveBeenCalledOnce();
  expect(mocks.updateSetting).toHaveBeenCalledOnce();
});

describe("workspace AI setting cache", () => {
  beforeEach(() => vi.clearAllMocks());

  test("checks the workspace name after a lost response without replaying the write", async () => {
    const store = createStore();
    store.workspace = create(WorkspaceSchema, {
      name: "workspaces/demo",
      title: "Demo",
    });
    const next = { ...store.workspace, title: "Platform" };
    mocks.updateWorkspace.mockRejectedValueOnce(
      new ConnectError("lost", Code.Unavailable)
    );
    mocks.getWorkspace.mockResolvedValueOnce(next);
    await store.updateWorkspace(next, ["title"], {
      byCaller: true,
      verify: true,
    });
    expect(store.workspace.title).toBe("Platform");
    expect(mocks.getWorkspace).toHaveBeenCalledOnce();
    expect(mocks.updateWorkspace).toHaveBeenCalledOnce();
  });

  test("a redacted API key cannot confirm a lost key update", async () => {
    const store = createStore();
    const error = new ConnectError("lost", Code.Unavailable);
    mocks.updateSetting.mockRejectedValueOnce(error);
    mocks.getSetting.mockResolvedValueOnce(aiSetting(true));
    await expect(
      store.upsertSetting({
        name: Setting_SettingName.AI,
        verifyAI: true,
        value: aiSetting(true).value!,
        updateMask: create(FieldMaskSchema, { paths: ["value.ai.api_key"] }),
      })
    ).rejects.toBe(error);
    expect(mocks.getSetting).toHaveBeenCalledOnce();
    expect(mocks.updateSetting).toHaveBeenCalledOnce();
    expect(store.serverInfo?.aiEnabled).toBe(false);
  });

  test("reads a cached setting again only when asked to", async () => {
    const store = createStore();
    store.settingsByName = {};
    store.settingRequests = {};
    mocks.getSetting.mockResolvedValueOnce(aiSetting(true));
    await store.getOrFetchSettingByName(Setting_SettingName.AI);
    await store.getOrFetchSettingByName(Setting_SettingName.AI);
    expect(mocks.getSetting).toHaveBeenCalledOnce();

    const later = aiSetting(false);
    mocks.getSetting.mockResolvedValueOnce(later);
    expect(await store.fetchSettingByName(Setting_SettingName.AI)).toBe(later);
    expect(await store.getOrFetchSettingByName(Setting_SettingName.AI)).toBe(
      later
    );
  });

  test("tells a setting that is not stored from one it could not read", async () => {
    const store = createStore();
    store.settingsByName = {};
    store.settingRequests = {};
    mocks.getSetting.mockRejectedValueOnce(
      new ConnectError("missing", Code.NotFound)
    );
    expect(
      await store.fetchSettingByName(Setting_SettingName.AI)
    ).toBeUndefined();

    const unavailable = new ConnectError("down", Code.Unavailable);
    mocks.getSetting.mockRejectedValue(unavailable);
    await expect(store.fetchSettingByName(Setting_SettingName.AI)).rejects.toBe(
      unavailable
    );
    expect(
      await store.getOrFetchSettingByName(Setting_SettingName.AI)
    ).toBeUndefined();
  });

  test("updates Ask AI availability from a successful setting response", async () => {
    const store = createStore();
    const enabled = aiSetting(true);
    mocks.updateSetting.mockResolvedValueOnce(enabled);

    await store.upsertSetting({
      name: Setting_SettingName.AI,
      value: enabled.value!,
    });

    expect(store.serverInfo?.aiEnabled).toBe(true);
    expect(store.settingsByName[enabled.name]).toBe(enabled);

    const disabled = aiSetting(false);
    mocks.updateSetting.mockResolvedValueOnce(disabled);
    await store.upsertSetting({
      name: Setting_SettingName.AI,
      value: disabled.value!,
    });
    expect(store.serverInfo?.aiEnabled).toBe(false);
  });

  test("updates the AI SQL review switch from a successful setting response", async () => {
    const store = createStore();
    const switchedOn = aiSetting(true, true);
    mocks.updateSetting.mockResolvedValueOnce(switchedOn);

    await store.upsertSetting({
      name: Setting_SettingName.AI,
      value: switchedOn.value!,
    });
    expect(store.serverInfo?.aiSqlReviewEnabled).toBe(true);

    const switchedOff = aiSetting(true, false);
    mocks.updateSetting.mockResolvedValueOnce(switchedOff);
    await store.upsertSetting({
      name: Setting_SettingName.AI,
      value: switchedOff.value!,
    });
    expect(store.serverInfo?.aiSqlReviewEnabled).toBe(false);
    expect(store.serverInfo?.aiEnabled).toBe(true);
  });

  test("does not change Ask AI availability when the setting save fails", async () => {
    const store = createStore();
    mocks.updateSetting.mockRejectedValueOnce(new Error("save failed"));

    await expect(
      store.upsertSetting({
        name: Setting_SettingName.AI,
        value: aiSetting(true).value!,
      })
    ).rejects.toThrow("save failed");

    expect(store.serverInfo?.aiEnabled).toBe(false);
  });

  test("does not change Ask AI availability for a validation-only response", async () => {
    const store = createStore();
    const setting = aiSetting(true);
    mocks.updateSetting.mockResolvedValueOnce(setting);

    await store.upsertSetting({
      name: Setting_SettingName.AI,
      value: setting.value!,
      validateOnly: true,
    });

    expect(store.serverInfo?.aiEnabled).toBe(false);
  });
});
