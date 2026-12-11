import { AudioPlayer, type AudioPlayerStatus } from "app-latheuikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
