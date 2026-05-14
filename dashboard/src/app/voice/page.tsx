import { VoiceClient } from "@/components/voice/VoiceClient";
import { readVoiceState } from "@/lib/voice/state";

export const dynamic = "force-dynamic";

export default async function VoicePage() {
  const state = await readVoiceState();
  return (
    <VoiceClient
      huddles={state.huddles}
      playback={state.playback}
      todayCount={state.todayCount}
      rules={state.rules}
      status={state.status}
    />
  );
}
