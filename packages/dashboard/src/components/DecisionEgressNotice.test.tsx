import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const auth = vi.hoisted(() => ({ can: (_p: string): boolean => true }));
vi.mock('../AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../api', () => ({ getProviderDescriptors: vi.fn() }));

import { getProviderDescriptors } from '../api';

const descriptors = [
  { id: 'typesafe', label: 'TypeSafe', nativeCapabilities: { decision: true } },
  { id: 'ollama', label: 'Ollama', nativeCapabilities: {} },
];
const models = [
  { id: 'typesafe/jev', provider: 'typesafe' },
  { id: 'ollama/qwen', provider: 'ollama' },
] as never;

const THIRD_PARTY = 'This provider is an external service: the text of requests and responses is sent to it, so it is shared with a third party. Use it only if your data policy allows.';
const VIA_CHAT = 'This model answers through a chat provider: the text of requests and responses is sent to it, and its confidence is declared by the model itself, not measured. Use it only if your data policy allows.';
const notes = () => screen.queryAllByRole('note').map(n => n.textContent);

async function renderFor(ids: string[], ...given: [unknown?]) {
  const m = given.length ? given[0] : models; // an explicit undefined means "models not loaded"
  const { DecisionEgressNoticeFor } = await import('./DecisionEgressNotice');
  return render(<DecisionEgressNoticeFor models={m as never} ids={ids} />);
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  auth.can = () => true;
  vi.mocked(getProviderDescriptors).mockResolvedValue(descriptors as never);
});

describe('DecisionEgressNoticeFor (ROUT-1016)', () => {
  it('a model of a native decision provider (TypeSafe) gets the third-party notice', async () => {
    await renderFor(['typesafe/jev']);
    await waitFor(() => expect(getProviderDescriptors).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 10));
    expect(notes()).toEqual([THIRD_PARTY]);
  });

  it('a chat model declared decision (local Ollama) gets only the via-chat notice', async () => {
    await renderFor(['ollama/qwen']);
    await waitFor(() => expect(notes()).toEqual([VIA_CHAT]));
  });

  it('a mixed list shows both notices once each', async () => {
    await renderFor(['typesafe/jev', 'ollama/qwen', 'ollama/qwen']);
    await waitFor(() => expect(notes()).toEqual([THIRD_PARTY, VIA_CHAT]));
  });

  it('an empty list keeps the third-party notice (as before)', async () => {
    await renderFor([]);
    await new Promise(r => setTimeout(r, 10));
    expect(notes()).toEqual([THIRD_PARTY]);
  });

  it('an id missing from the models (deleted) falls back to the third-party notice', async () => {
    await renderFor(['ollama/gone']);
    await new Promise(r => setTimeout(r, 10));
    expect(notes()).toEqual([THIRD_PARTY]);
  });

  it('models not loaded yet fall back to the third-party notice', async () => {
    await renderFor(['ollama/qwen'], undefined);
    await new Promise(r => setTimeout(r, 10));
    expect(notes()).toEqual([THIRD_PARTY]);
  });

  it('descriptors that fail to load fall back to the third-party notice', async () => {
    vi.mocked(getProviderDescriptors).mockRejectedValue(new Error('boom'));
    await renderFor(['ollama/qwen']);
    await new Promise(r => setTimeout(r, 10));
    expect(notes()).toEqual([THIRD_PARTY]);
  });

  it('without connections:read the descriptors are not asked and the notice stays prudent', async () => {
    auth.can = () => false;
    await renderFor(['ollama/qwen']);
    await new Promise(r => setTimeout(r, 10));
    expect(getProviderDescriptors).not.toHaveBeenCalled();
    expect(notes()).toEqual([THIRD_PARTY]);
  });
});
