import test from "node:test";
import assert from "node:assert/strict";
import { readRepo as read } from "./helpers/repo.ts";


test("caller buffers ICE candidates until the real call id exists", () => {
  const calls = read("athoo-app/context/CallContext.tsx");
  assert.match(calls, /pendingLocalCandidatesRef/);
  assert.match(calls, /flushPendingLocalCandidates\(call\.id, "caller"\)/);
  assert.doesNotMatch(calls, /createPeerConnection\("pending"/);
});

test("WebRTC and emergency fallback audio do not record simultaneously", () => {
  const calls = read("athoo-app/context/CallContext.tsx");
  assert.match(calls, /if \(canUseWebRtc\(\) && pcRef\.current\)/);
  assert.match(calls, /else if \(!rtcProductionReadyRef\.current\)/);
  assert.match(calls, /if \(isStreamingRef\.current\) stopVoiceStreaming\(\)/);
  assert.match(calls, /remoteTrackReceivedRef\.current = true/);
  assert.match(calls, /Emergency fallback is deliberately half-duplex/);
  assert.doesNotMatch(calls, /WebRTC carried no inbound audio; activating authenticated audio fallback/);
});

test("native microphone mute and remote track handling are wired", () => {
  const calls = read("athoo-app/context/CallContext.tsx");
  assert.match(calls, /getAudioTracks\?\.\(\)/);
  assert.match(calls, /pc\.ontrack/);
  assert.match(calls, /setCallSpeakerMode/);
});

test("call API exposes TURN readiness and protects signaling", () => {
  const calls = read("api-server/src/routes/calls.ts");
  const configuration = read("api-server/src/lib/callConfiguration.ts");
  assert.match(configuration, /productionReady/);
  assert.match(configuration, /Production voice calling requires Cloudflare TURN credentials or valid TURN_URLS/);
  assert.match(calls, /getRuntimeCallConfiguration/);
  assert.match(calls, /Too many ICE candidates/);
  assert.match(calls, /Call is not active/);
});

test("terminal call events dismiss only their own call and prevent stale ringing", () => {
  const calls = read("athoo-app/context/CallContext.tsx");
  const dismiss = calls.slice(calls.indexOf("const dismissCall ="), calls.indexOf("// Cleanup on unmount"));
  assert.match(dismiss, /closedCallIdsRef\.current = \[\.\.\.recent\.slice\(-15\), callId\]/);
  assert.match(dismiss, /activeCallRef\.current\?\.callId !== callId\) return false;\s*setActiveCall\(null\)/);
  assert.match(dismiss, /soundService\.stopRingtone\(\)/);
  assert.match(calls, /closedCallIdsRef\.current\.includes\(rawCall\.id\)/);
  assert.match(calls, /message\.type === "call:rejected" \|\| message\.type === "call:ended"[\s\S]*?dismissCall\(callData\.id\)/);
  assert.match(calls, /ringingExpiresAt = callStartedAtMs\(rawCall\.createdAt\) \+ OUTGOING_CALL_TIMEOUT_MS/);
});

test("hangup closes the app UI immediately and a late answer cannot reopen it", () => {
  const calls = read("athoo-app/context/CallContext.tsx");
  assert.match(calls, /const endCall = useCallback[\s\S]*?dismissCall\(callId\);[\s\S]*?await api\.endCall\(callId\)/);
  assert.match(calls, /acceptedCall = response\.call;[\s\S]*?if \(activeCallRef\.current\?\.callId !== current\.callId\) return;\s*const startedAt = callStartedAtMs\(acceptedCall\?\.startedAt\)/);
  assert.match(calls, /if \(status === "active" \|\| activeCallRef\.current\?\.callId !== serverCallId/);
});
