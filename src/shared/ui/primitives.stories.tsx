import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within, waitFor } from 'storybook/test';
import { Button, Input, Picker, Modal, Avatar, ErrorState, EmptyState, Markdown } from './index';
const meta = { title: 'Design system/Primitives', parameters: { layout: 'padded' } } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const Buttons: Story = {
  render: () => (
    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
      <Button variant="default">Create issue</Button>
      <Button>Save view</Button>
      <Button variant="ghost">Cancel</Button>
      <Button variant="danger">Revoke token</Button>
      <Button disabled>Saving…</Button>
    </div>
  ),
};
export const People: Story = {
  render: () => (
    <div style={{ display: 'flex', gap: 12 }}>
      <Avatar name="Alex Morgan" />
      <Avatar name="Jamie Chen" />
      <Avatar name="Sam Rivera" />
      <Avatar name={null} />
      <Avatar name="Taylor Park" size="md" />
    </div>
  ),
};
export const Empty: Story = {
  render: () => (
    <EmptyState
      title="You're all caught up"
      description="Assignments, comments, and updates will appear here."
    />
  ),
};
export const Failure: Story = {
  render: () => (
    <ErrorState message="This item changed. Reload the current version before saving." />
  ),
};
export const LongMarkdown: Story = {
  render: () => (
    <Markdown>
      {
        '# A useful issue\n\n## Acceptance criteria\n- [x] Works with a keyboard\n- [ ] Preserves a local draft\n\n| State | Expected |\n|---|---|\n| Error | Keep draft |\n\n**Bold**, `code`, and [safe links](https://example.com).\n\n<script>alert(1)</script>\n\n![External image](https://example.com/tracking.png)'
      }
    </Markdown>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('heading', { name: 'A useful issue' })).toBeVisible();
    await expect(canvasElement.querySelector('script')).toBeNull();
    await expect(canvasElement.querySelector('img')).toBeNull();
  },
};
function InteractivePicker() {
  const [value, setValue] = useState('todo');
  return (
    <>
      <Picker
        aria-label="Status"
        value={value}
        onChange={setValue}
        options={[
          { value: 'todo', label: 'Todo' },
          { value: 'started', label: 'In progress' },
          { value: 'done', label: 'Done' },
        ]}
      />
      <p data-testid="selected-status">{value}</p>
    </>
  );
}
export const StatusPicker: Story = {
  render: () => <InteractivePicker />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('combobox', { name: 'Status' }));
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByRole('listbox', { name: 'Status' })).toBeVisible();
    // The portalled popup mounts asynchronously after the trigger event.
    await userEvent.click(await page.findByRole('option', { name: 'Done' }));
    await waitFor(() => expect(canvas.getByTestId('selected-status')).toHaveTextContent('done'));
    // Select may keep its options mounted. Hidden + inert, not DOM removal, defines closure.
    await waitFor(() => expect(page.queryByRole('listbox')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        canvasElement.ownerDocument.querySelector('.picker-popup')?.closest('.popover-positioner'),
      ).toHaveAttribute('hidden'),
    );
    await waitFor(() =>
      expect(canvasElement.ownerDocument.querySelector('[data-base-ui-focus-guard]')).toBeNull(),
    );
    await waitFor(() => expect(canvas.getByRole('combobox', { name: 'Status' })).toHaveFocus());
    await expect(canvas.getByRole('combobox', { name: 'Status' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  },
};
function PeoplePickerExample() {
  const [value, setValue] = useState('sam');
  return (
    <Picker
      aria-label="Assignee"
      value={value}
      onChange={setValue}
      options={[
        { value: 'jamie', label: 'Jamie Chen', avatar_url: null },
        {
          value: 'sam',
          label: 'Sam Rivera',
          avatar_url: null,
          description: 'Member · Needs review',
        },
        {
          value: 'sam-imported',
          label: 'Sam Rivera',
          avatar_url: null,
          description: 'Imported · Needs review',
        },
        { value: 'codex', label: 'Codex', avatar_url: null, description: 'Bot' },
      ]}
    />
  );
}
/** Identical names held apart by an identity conflict stay distinguishable. */
export const PeoplePicker: Story = {
  render: () => <PeoplePickerExample />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const trigger = canvas.getByRole('combobox', { name: 'Assignee' });
    await expect(trigger).toHaveTextContent('Sam Rivera');
    await expect(trigger).not.toHaveTextContent('Needs review');
    await userEvent.click(trigger);
    const page = within(canvasElement.ownerDocument.body);
    await expect(
      await page.findByRole('option', { name: /Imported · Needs review/ }),
    ).toBeVisible();
    await expect(page.getByRole('option', { name: /Codex/ })).toHaveTextContent('Bot');
    await userEvent.click(page.getByRole('option', { name: /Imported · Needs review/ }));
    await waitFor(() => expect(page.queryByRole('listbox')).not.toBeInTheDocument());
    await expect(trigger).not.toHaveTextContent('Needs review');
  },
};
function DialogExample() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open dialog</Button>
      <Modal open={open} onOpenChange={setOpen} title="New task">
        <Input aria-label="Title" data-autofocus placeholder="A clear outcome" />
        <Button onClick={() => setOpen(false)}>Create issue</Button>
      </Modal>
    </>
  );
}
export const KeyboardDialog: Story = {
  render: () => <DialogExample />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Open dialog' }));
    const page = within(canvasElement.ownerDocument.body);
    await expect(page.getByRole('dialog')).toBeVisible();
    await waitFor(() => expect(page.getByRole('textbox', { name: 'Title' })).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    // Base UI keeps the popup mounted until its exit transition finishes.
    await waitFor(() => expect(page.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(canvas.getByRole('button', { name: 'Open dialog' })).toHaveFocus());
  },
};
