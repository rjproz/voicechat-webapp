/**
 * RNNoise AudioWorklet processor for VoiceMesh.
 *
 * Receives microphone audio in 128-sample render quanta, batches it into the
 * 480-sample frames RNNoise expects, and emits denoised mono audio. Processing
 * happens inside the AudioWorklet so the main UI thread stays responsive.
 */

import createRNNWasmModuleSync from './rnnoise-sync.js';

const FRAME_SIZE = 480;
const MAX_QUEUED_FRAMES = 4;

class VoiceMeshRnnoiseProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.module = null;
    this.state = 0;
    this.inPtr = 0;
    this.outPtr = 0;
    this.inPos = 0;
    this.inFrame = new Float32Array(FRAME_SIZE);
    this.outFrames = [];
    this.currentOut = null;
    this.currentOutPos = FRAME_SIZE;
    this.ready = false;

    this.port.onmessage = (event) => {
      if (event.data?.type === 'destroy') this.destroy();
    };

    try {
      const module = createRNNWasmModuleSync();
      this.module = module;
      this.state = module._rnnoise_create(0);
      this.inPtr = module._malloc(FRAME_SIZE * 4);
      this.outPtr = module._malloc(FRAME_SIZE * 4);
      if (!this.state || !this.inPtr || !this.outPtr) {
        throw new Error('RNNoise memory allocation failed');
      }
      this.ready = true;
      this.port.postMessage({ type: 'ready', mode: 'rnnoise' });
    } catch (error) {
      this.fail(error);
    }
  }

  fail(error) {
    this.ready = false;
    this.port.postMessage({
      type: 'error',
      message: String(error?.message || error || 'RNNoise failed'),
    });
  }

  process(inputs, outputs) {
    const output = outputs[0]?.[0];
    if (!output) return true;

    // Drain previously processed frames first; silence while the denoiser is
    // still warming up.
    for (let index = 0; index < output.length; index += 1) {
      if (!this.currentOut || this.currentOutPos >= FRAME_SIZE) {
        this.currentOut = this.outFrames.length ? this.outFrames.shift() : null;
        this.currentOutPos = 0;
      }
      output[index] = this.currentOut ? this.currentOut[this.currentOutPos++] : 0;
    }

    const input = inputs[0]?.[0];
    if (!this.ready || !input) return true;

    for (let index = 0; index < input.length; index += 1) {
      // RNNoise expects 16-bit PCM range samples.
      this.inFrame[this.inPos++] = input[index] * 32768;

      if (this.inPos === FRAME_SIZE) {
        this.inPos = 0;
        try {
          const module = this.module;
          const heap = module.HEAPF32;
          const inOffset = this.inPtr >> 2;
          const outOffset = this.outPtr >> 2;

          heap.set(this.inFrame, inOffset);
          module._rnnoise_process_frame(this.state, this.outPtr, this.inPtr);

          const processed = new Float32Array(FRAME_SIZE);
          for (let sample = 0; sample < FRAME_SIZE; sample += 1) {
            processed[sample] = heap[outOffset + sample] / 32768;
          }
          this.outFrames.push(processed);
          if (this.outFrames.length > MAX_QUEUED_FRAMES) this.outFrames.shift();
        } catch (error) {
          this.fail(error);
          return true;
        }
      }
    }

    return true;
  }

  destroy() {
    try {
      if (this.module) {
        if (this.state) this.module._rnnoise_destroy(this.state);
        if (this.inPtr) this.module._free(this.inPtr);
        if (this.outPtr) this.module._free(this.outPtr);
      }
    } catch {
      /* ignore */
    }

    this.state = 0;
    this.inPtr = 0;
    this.outPtr = 0;
    this.ready = false;
    this.outFrames = [];
    this.currentOut = null;
    this.port.close();
  }
}

registerProcessor('voicemesh-rnnoise', VoiceMeshRnnoiseProcessor);
