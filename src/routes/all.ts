import type { Route } from "../router";
import { adminRoutes } from "./admin";
import { auditorRoutes } from "./auditors";
import { boardRoutes } from "./boards";
import { branchRepairRoutes } from "./branch-repairs";
import { changeRoutes } from "./changes";
import { checkRoutes } from "./checks";
import { claudeLoginRoutes } from "./claude-logins";
import { commandRoutes } from "./commands";
import { conciergeRoutes } from "./concierge";
import { connectionRoutes } from "./connections";
import { consoleRoutes } from "./console";
import { consoleJobRoutes } from "./console-jobs";
import { consoleRefDeletionRoutes } from "./console-ref-deletions";
import { consoleTurnRoutes } from "./console-turn";
import { conversationRoutes } from "./conversations";
import { credentialRoutes } from "./credentials";
import { deviceRoutes } from "./devices";
import { efficiencyRoutes } from "./efficiency";
import { eventRoutes } from "./events";
import { fastFixRoutes } from "./fast-fixes";
import { feedRoutes } from "./feeds";
import { flagRoutes } from "./flags";
import { jobChatRoutes } from "./job-chat";
import { jobRoutes } from "./jobs";
import { kitFaultRoutes } from "./kit-faults";
import { managedModeRoutes } from "./managed-mode";
import { notificationRoutes } from "./notifications";
import { pcAgentRoutes } from "./pc-agents";
import { projectRoutes } from "./projects";
import { proposalRoutes } from "./proposals";
import { prRoutes } from "./prs";
import { runRoutes } from "./runs";
import { scheduleRoutes } from "./schedule";
import { settingsRoutes } from "./settings";
import { taskRoutes } from "./tasks";
import { usageWindowRoutes } from "./usage-windows";

/** Every route under /v1 and /d/v1. */
export const routes: Route[] = [
  ...taskRoutes, ...jobRoutes, ...jobChatRoutes, ...flagRoutes, ...deviceRoutes, ...eventRoutes, ...settingsRoutes, ...scheduleRoutes, ...proposalRoutes, ...notificationRoutes, ...conversationRoutes, ...commandRoutes, ...connectionRoutes, ...claudeLoginRoutes, ...credentialRoutes, ...branchRepairRoutes, ...consoleRoutes, ...consoleTurnRoutes, ...consoleJobRoutes, ...consoleRefDeletionRoutes, ...conciergeRoutes,
  ...usageWindowRoutes, ...runRoutes, ...prRoutes, ...projectRoutes, ...feedRoutes, ...adminRoutes, ...auditorRoutes, ...changeRoutes, ...kitFaultRoutes, ...checkRoutes, ...pcAgentRoutes, ...boardRoutes, ...efficiencyRoutes, ...fastFixRoutes, ...managedModeRoutes,
];
