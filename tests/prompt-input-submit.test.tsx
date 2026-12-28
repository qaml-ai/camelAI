import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PromptInput } from '@/components/prompt-input';

it('a held Enter neither resends the draft nor stops the run after acknowledgement', () => {
  const props = { onChange: vi.fn(), onSubmit: vi.fn(), onStop: vi.fn(), enableVoiceRecording: false };
  const { rerender } = render(<PromptInput {...props} value="update" />);
  const input = screen.getByRole('textbox', { name: 'Message' });
  expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter', repeat: true });
  rerender(<PromptInput {...props} value="" isAssistantRunning />);
  expect(screen.getByRole('button', { name: 'Stop generating' })).toBeEnabled();
  fireEvent.keyDown(input, { key: 'Enter', repeat: true });
  expect(props.onStop).not.toHaveBeenCalled();
  expect(props.onSubmit).toHaveBeenCalledOnce();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(props.onStop).toHaveBeenCalledOnce();
});

it('keeps Stop reachable while editing a follow-up without submitting it', () => {
  const props = { onChange: vi.fn(), onSubmit: vi.fn(), onStop: vi.fn(), enableVoiceRecording: false };
  render(<PromptInput {...props} value="My next question" isAssistantRunning />);
  fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
  expect(props.onStop).toHaveBeenCalledOnce();
  expect(props.onSubmit).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox')).toHaveValue('My next question');
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  expect(props.onSubmit).toHaveBeenCalledOnce();
  expect(props.onStop).toHaveBeenCalledOnce();
});

it('submits an attachment-only follow-up instead of stopping the run on Enter', () => {
  const props = { onChange: vi.fn(), onSubmit: vi.fn(), onStop: vi.fn(), enableVoiceRecording: false };
  const file = { id: '1', path: 'uploads/report.csv', name: 'report.csv', status: 'complete' as const };
  render(<PromptInput {...props} value="" isAssistantRunning attachments={[file]} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(props.onStop).not.toHaveBeenCalled();
  expect(props.onSubmit).toHaveBeenCalledOnce();
});
