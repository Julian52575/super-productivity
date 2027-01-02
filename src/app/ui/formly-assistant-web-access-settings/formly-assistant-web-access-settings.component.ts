import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { MatButton } from '@angular/material/button';
import { MatCheckbox } from '@angular/material/checkbox';
import { FormlyFieldConfig, FormlyModule } from '@ngx-formly/core';
import { FieldType } from '@ngx-formly/material';
import { TranslatePipe } from '@ngx-translate/core';
import { AssistantAccessScope } from '../../../../electron/shared-with-frontend/assistant-access.model';
import {
  AssistantWebBridgeService,
  AssistantWebBridgeStatus,
} from '../../core/assistant-web-bridge/assistant-web-bridge.service';
import { T } from '../../t.const';

const BRIDGE_FILE = '~/super-productivity-bridge.cjs';

const STATUS_LABELS: Record<Exclude<AssistantWebBridgeStatus, 'OFF'>, string> = {
  WAITING: T.GCF.MISC.ASSISTANT_WEB_ACCESS_STATUS_WAITING,
  CONNECTED: T.GCF.MISC.ASSISTANT_WEB_ACCESS_STATUS_CONNECTED,
  DENIED: T.GCF.MISC.ASSISTANT_WEB_ACCESS_STATUS_DENIED,
  UNAUTHORIZED: T.GCF.MISC.ASSISTANT_WEB_ACCESS_STATUS_UNAUTHORIZED,
  BUSY: T.GCF.MISC.ASSISTANT_WEB_ACCESS_STATUS_BUSY,
};

/**
 * Assistant (MCP) access of the web app. Unlike on desktop the page has to keep
 * the access key itself, so the setup command always contains it.
 */
@Component({
  selector: 'formly-assistant-web-access-settings',
  templateUrl: './formly-assistant-web-access-settings.component.html',
  styleUrl:
    '../formly-assistant-access-settings/formly-assistant-access-settings.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormlyModule, MatButton, MatCheckbox, TranslatePipe],
})
export class FormlyAssistantWebAccessSettingsComponent extends FieldType<FormlyFieldConfig> {
  readonly T = T;
  readonly bridge = inject(AssistantWebBridgeService);

  readonly scopeOptions: readonly { scope: AssistantAccessScope; label: string }[] = [
    { scope: 'tasks:read', label: T.GCF.MISC.ASSISTANT_ACCESS_SCOPE_READ },
    { scope: 'tasks:read_notes', label: T.GCF.MISC.ASSISTANT_ACCESS_SCOPE_READ_NOTES },
    { scope: 'tasks:capture', label: T.GCF.MISC.ASSISTANT_ACCESS_SCOPE_CAPTURE },
    { scope: 'tasks:edit', label: T.GCF.MISC.ASSISTANT_ACCESS_SCOPE_EDIT },
    { scope: 'tasks:track', label: T.GCF.MISC.ASSISTANT_ACCESS_SCOPE_TRACK },
  ];

  readonly statusLabel = computed(() => {
    const status = this.bridge.status();
    return status === 'OFF' ? undefined : STATUS_LABELS[status];
  });
  readonly isError = computed(() =>
    ['DENIED', 'UNAUTHORIZED', 'BUSY'].includes(this.bridge.status()),
  );
  readonly setupCommand = computed(() => {
    const scriptUrl = new URL('assets/mcp-web-bridge/bridge.cjs', document.baseURI).href;
    return (
      `curl -fsSo ${BRIDGE_FILE} ${scriptUrl}\n` +
      `claude mcp add super-productivity --scope user ` +
      `--env SP_ACCESS_KEY=${this.bridge.access().key} ` +
      `--env SP_APP_ORIGIN=${location.origin} -- node ${BRIDGE_FILE}`
    );
  });

  selectText(event: FocusEvent): void {
    (event.target as HTMLTextAreaElement | null)?.select();
  }
}
