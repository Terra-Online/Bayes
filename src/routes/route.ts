import type { Hono } from "hono";

import type { AppEnv } from "@/types/app";

import { createRoutes as createAdminReportsRoutes } from "./admin-reports/createRoutes";
import { createRoutes as createAuthRoutes } from "./auth/createRoutes";
import { createRoutes as createBindingRoutes } from "./binding/createRoutes";
import { createRoutes as createDemoRoutes } from "./demo/createRoutes";
import { createRoutes as createFeedbackRoutes } from "./feedback/createRoutes";
import { createRoutes as createDiscordReplyRoutes } from "./feedback/discordReplyRoutes";
import { createRoutes as createHealthRoutes } from "./health/createRoutes";
import { createRoutes as createLocatorRoutes } from "./locator/createRoutes";
import { createRoutes as createHeatmapRoutes } from "./locator/heatmapRoutes";
import { createRoutes as createLocatorPositionRoutes } from "./locator/positionRoutes";
import { createRoutes as createMeRoutes } from "./me/createRoutes";
import { createRoutes as createUgcAdministrationRoutes } from "./moderation/administrationRoutes";
import { createRoutes as createModerationRoutes } from "./moderation/createRoutes";
import { createRoutes as createNotifyRoutes } from "./notify/createRoutes";
import { createDocumentation } from "./openapi/documentation";
import { createRoutes as createProfileRoutes } from "./profile/createRoutes";
import { createRoutes as createProgressRoutes } from "./progress/createRoutes";
import { createRoutes as createRootRoutes } from "./root/createRoutes";
import { createRoutes as createSyncRoutes } from "./sync/createRoutes";
import { createRoutes as createDetailRoutes } from "./ugc/detailRoutes";
import { createRoutes as createPreviewRoutes } from "./ugc/previewRoutes";
import {
  createQueries as createCommentQueries,
  createRoutes as createCommentReadRoutes,
} from "./uploads/commentReadRoutes";
import { createRoutes as createCommentTranslationRoutes } from "./uploads/commentTranslationRoutes";
import { createRoutes as createCommentWriteRoutes } from "./uploads/commentWriteRoutes";
import { createRoutes as createImageFileRoutes } from "./uploads/imageFileRoutes";
import { createRoutes as createImageReadRoutes } from "./uploads/imageReadRoutes";
import { createRoutes as createImageWriteRoutes } from "./uploads/imageWriteRoutes";

export function mountRoutes<E extends AppEnv<{ requestId: string }>>(app: Hono<E>): void {
  // @waf-ignore: local/demo-only helper; keep this path out of the production allowlist.
  app.route("/__demo", createDemoRoutes());
  app.route("/health/v1", createHealthRoutes());
  app.route("/admin/v1/reports", createAdminReportsRoutes());
  app.route("/auth/v1", createProfileRoutes());
  app.route("/auth/v1", createAuthRoutes());
  app.route("/binding/v1", createBindingRoutes());
  app.route("/feedback/v1", createFeedbackRoutes());
  app.route("/feedback/v1", createDiscordReplyRoutes());
  app.route("/locator", createHeatmapRoutes());
  app.route("/locator", createLocatorPositionRoutes());
  app.route("/locator", createLocatorRoutes());
  app.route("/progress/v1", createProgressRoutes());
  app.route("/sync/v1", createSyncRoutes());
  app.route("/ugc/v1", createCommentQueries("ugc"));
  app.route("/ugc/v1", createImageReadRoutes("ugc"));
  app.route("/ugc/v1", createDetailRoutes());
  app.route("/ugc/v1", createPreviewRoutes());
  app.route("/uploads/v1", createCommentReadRoutes());
  app.route("/uploads/v1", createCommentWriteRoutes());
  app.route("/uploads/v1", createImageReadRoutes("uploads"));
  app.route("/uploads/v1", createImageWriteRoutes());
  app.route("/uploads/v1", createImageFileRoutes());
  app.route("/uploads/v1", createCommentTranslationRoutes());
  app.route("/moderation/v1", createModerationRoutes());
  app.route("/moderation/v1", createUgcAdministrationRoutes());
  app.route("/notify/v1", createNotifyRoutes());
  app.route("/me/v1", createMeRoutes());
  app.route("/", createRootRoutes());
  const docs = createDocumentation(app);
  app.route("/openapi.json", docs.spec);
  app.route("/doc", docs.redirect);
  app.route("/docs", docs.ui);
}
