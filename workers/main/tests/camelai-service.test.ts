import { describe, expect, it, vi } from 'vitest';
import { buildWorkspaceScopedR2Key } from '../../../src/lib/workspace-r2-paths.js';
import { createCamelAiService } from '../src/camelai-service.js';

const props = { orgId: 'org-one', workspaceId: 'workspace-one', userId: 'user-one' };

describe('CamelAiService in-process implementation', () => {
  it('reads mounted audio from the caller workspace and transcribes its bytes', async () => {
    const get = vi.fn(async () => ({
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    }));
    const run = vi.fn(async () => ({ text: '  hello  ' }));
    const service = createCamelAiService({
      env: { R2_BUCKET: { get }, AI: { run } } as never,
      props,
      waitUntil: () => {},
    });

    await expect(service.transcribeAudio({ path: 'uploads/speech.wav' }))
      .resolves.toEqual({ text: 'hello' });
    expect(get).toHaveBeenCalledWith(
      buildWorkspaceScopedR2Key(props.orgId, props.workspaceId, 'user-uploads/speech.wav'),
    );
    expect(run).toHaveBeenCalledWith('@cf/openai/whisper-large-v3-turbo', { audio: 'AQID' });
  });

  it('rejects mounted paths that could escape the workspace directory', async () => {
    const get = vi.fn();
    const run = vi.fn();
    const service = createCamelAiService({
      env: { R2_BUCKET: { get }, AI: { run } } as never,
      props,
      waitUntil: () => {},
    });

    await expect(service.transcribeAudio({ path: 'uploads/../other/speech.wav' }))
      .rejects.toThrow('path must start with uploads/ or outputs/');
    expect(get).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('accepts base64 audio without accessing workspace storage', async () => {
    const run = vi.fn(async () => ({ text: 'hello' }));
    const service = createCamelAiService({
      env: { AI: { run } } as never,
      props,
      waitUntil: () => {},
    });

    await expect(service.transcribeAudio('data:audio/wav;base64,AQID'))
      .resolves.toEqual({ text: 'hello' });
    expect(run).toHaveBeenCalledWith('@cf/openai/whisper-large-v3-turbo', { audio: 'AQID' });
  });
});
