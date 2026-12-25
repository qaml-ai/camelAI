import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PromptInput } from '@/components/prompt-input';

it('a held Enter neither resends the draft nor stops the run after acknowledgement', () => {
  const props = { onChange: vi.fn(), onSubmit: vi.fn(), onStop: vi.fn(), enableVoiceRecording: false };
  const { rerender } = render(<PromptInput {...props} value="update" />);
  const input = screen.getByRole('textbox');
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter', repeat: true });
  rerender(<PromptInput {...props} value="" isAssistantRunning />);
  fireEvent.keyDown(input, { key: 'Enter', repeat: true });
  expect(props.onStop).not.toHaveBeenCalled();
  expect(props.onSubmit).toHaveBeenCalledOnce();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(props.onStop).toHaveBeenCalledOnce();
});
