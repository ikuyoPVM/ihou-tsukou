import type { UiActions, UiStore } from './store';
import { useUiState } from './store';
import { QuickTranslateWidget } from './QuickTranslateWidget';
import { SelectionPopover } from './SelectionPopover';
import { SubtitleOverlay } from './SubtitleOverlay';
import { SubtitlePanel } from './SubtitlePanel';

interface Props {
  store: UiStore;
  actions: UiActions;
}

export function OverlayApp({ store, actions }: Props) {
  const state = useUiState(store);
  const hasChatModel = state.models.some(
    (model) => model.enabled && model.protocol === 'openai-chat',
  );

  return (
    <>
      <SelectionPopover trigger={state.trigger} selection={state.selection} actions={actions} />
      <SubtitleOverlay overlay={state.overlay} />
      {state.panelOpen && <SubtitlePanel state={state} actions={actions} />}
      {!state.panelOpen && (
        <QuickTranslateWidget
          page={state.pageState}
          subtitle={state.subtitleState}
          mode={state.quickMode}
          open={state.quickOpen}
          hasChatModel={hasChatModel}
          actions={actions}
        />
      )}
      {state.toast && (
        <div className="pgp-toast" data-kind={state.toast.kind}>
          {state.toast.message}
        </div>
      )}
    </>
  );
}