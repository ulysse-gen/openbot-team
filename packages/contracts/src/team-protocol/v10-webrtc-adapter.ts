import { TEAM_API_ROUTES } from "../team-api-routes";
import { decodeQueueSaveReconcileInput, decodeQueueSaveReconcileOutcome, isQueueReconcileRoute } from "./queue-edit-v1";
import { withQueueResponseWelcome } from "./queue-welcome-v1";
import { encodeTeamProtocolV8WebRtcHttpResponse } from "./v8-webrtc-adapter";
import {
  decodeTeamProtocolV9WebRtcHttpRequest,
  decodeTeamProtocolV9WebRtcHttpResponse,
  encodeTeamProtocolV9WebRtcHttpRequest,
} from "./v9-webrtc-adapter";
import { decodeTeamProtocolSupportV10, hasTeamProtocolV10Lists } from "./v10";
import { decodeTeamProtocolV2Json } from "./webrtc-framing";

type RequestOptions = { preserveSemanticTags?: boolean; agentCreateModel?: boolean };
export function encodeTeamProtocolV10WebRtcHttpRequest(
  method: string,
  path: string,
  value: unknown,
  options: RequestOptions = {},
) {
  return isQueueReconcileRoute(method, path)
    ? decodeTeamProtocolV2Json(decodeQueueSaveReconcileInput(value))
    : encodeTeamProtocolV9WebRtcHttpRequest(method, path, value, options);
}
export function decodeTeamProtocolV10WebRtcHttpRequest(
  method: string,
  path: string,
  value: unknown,
  options: RequestOptions = {},
) {
  return isQueueReconcileRoute(method, path)
    ? decodeTeamProtocolV2Json(decodeQueueSaveReconcileInput(value))
    : decodeTeamProtocolV9WebRtcHttpRequest(method, path, value, options);
}
export function encodeTeamProtocolV10WebRtcHttpResponse(
  method: string,
  path: string,
  status: number,
  value: unknown,
  options: Parameters<typeof encodeTeamProtocolV8WebRtcHttpResponse>[4] = {},
) {
  return isQueueReconcileRoute(method, path) && status < 400
    ? decodeTeamProtocolV2Json({ outcome: decodeQueueSaveReconcileOutcome(value) })
    : encodeTeamProtocolV8WebRtcHttpResponse(method, path, status, value, options);
}
export function decodeTeamProtocolV10WebRtcHttpResponse(
  method: string,
  path: string,
  status: number,
  value: unknown,
  queueWelcome = false,
) {
  if (isQueueReconcileRoute(method, path) && status < 400)
    return decodeTeamProtocolV2Json({ outcome: decodeQueueSaveReconcileOutcome(value) });
  if (method === "GET" && path === TEAM_API_ROUTES.compatibility && status === 200 && hasTeamProtocolV10Lists(value))
    return decodeTeamProtocolV2Json({ ...decodeTeamProtocolSupportV10(value) });
  const decoded = decodeTeamProtocolV9WebRtcHttpResponse(method, path, status, value);
  return queueWelcome ? withQueueResponseWelcome(method, path, status, decoded, value) : decoded;
}
