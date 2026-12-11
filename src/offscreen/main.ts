import { computeRms, resampleLinear } from '../asr/audio-chunker';
import { arrayBufferToBase64, encodePcm16Wav } from '../shared/wav';

interface StartMessage {
  type: 'offscreen.startTabAsr';
  streamId: string;
  tabId: number;
  chunkSeconds?: number;
}

interface StopMessage {
  type: 'offscreen.stopTabAsr';
  tabId?: number;
}

let activeTabId: number | null = null;
let stream: MediaStream | null = null;
let context: AudioContext | null = null;
let source: MediaStreamAudioSourceNode | null = null;
let workletNode: AudioWorkletNode | null = null;
let pcm: Float32Array[] = [];
let bufferedSamples = 0;
let chunkSamples = 16_000 * 4;
const TARGET_RATE = 16_000;

async function stopCapture(): Promise<void> {
  activeTabId = null;
  if (workletNode) {
    workletNode.port.onmessage = null;
    try {
      workletNode.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    workletNode = null;
  }
  try {
    source?.disconnect();
  } catch {
    // Ignore.
  }
  source = null;
  if (context && context.state !== 'closed') {
    await context.close().catch(() => undefined);
  }
  context = null;
  if (stream) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore.
      }
    }
    stream = null;
  }
  pcm = [];
  bufferedSamples = 0;
}

function flushChunk(): void {
  if (bufferedSamples === 0 || activeTabId === null) return;
  const tabId = activeTabId;
  const merged = new Float32Array(bufferedSamples);
  let offset = 0;
  for (const part of pcm) {
    merged.set(part, offset);
    offset += part.length;
  }
  pcm = [];
  bufferedSamples = 0;
  if (computeRms(merged) < 0.0015) return;
  const wav = encodePcm16Wav(merged, TARGET_RATE);
  const buffer = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) as ArrayBuffer;
  const audioBase64 = arrayBufferToBase64(buffer);
  void chrome.runtime
    .sendMessage({
      type: 'offscreen.audioChunk',
      tabId,
      audioBase64,
      mimeType: 'audio/wav',
    })
    .catch(() => undefined);
}

async function startCapture(message: StartMessage): Promise<void> {
  await stopCapture();
  const media = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: message.streamId,
      },
    } as unknown as MediaTrackConstraints,
    video: false,
  });
  stream = media;
  activeTabId = message.tabId;
  chunkSamples = Math.floor(TARGET_RATE * (message.chunkSeconds ?? 4));
  context = new AudioContext();
  if (context.state === 'suspended') await context.resume();
  await context.audioWorklet.addModule(chrome.runtime.getURL('audio-worklet.js'));
  source = context.createMediaStreamSource(media);
  // Keep tab audio audible to the user while capturing for ASR.
  source.connect(context.destination);
  workletNode = new AudioWorkletNode(context, 'ihou-pcm-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
  });
  const silentSink = context.createGain();
  silentSink.gain.value = 0;
  source.connect(workletNode);
  workletNode.connect(silentSink);
  silentSink.connect(context.destination);
  workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
    if (!context || activeTabId === null || !(event.data instanceof Float32Array)) return;
    const resampled = resampleLinear(event.data, context.sampleRate, TARGET_RATE);
    pcm.push(resampled);
    bufferedSamples += resampled.length;
    if (bufferedSamples >= chunkSamples) flushChunk();
  };
  for (const track of media.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (activeTabId === message.tabId) {
        void stopCapture();
      }
    });
  }
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  const req = message as StartMessage | StopMessage;
  if (req.type === 'offscreen.startTabAsr') {
    void startCapture(req)
      .then(() => sendResponse({ ok: true }))
      .catch((error) =>
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
    return true;
  }
  if (req.type === 'offscreen.stopTabAsr') {
    if (req.tabId === undefined || req.tabId === activeTabId) {
      void stopCapture().then(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
