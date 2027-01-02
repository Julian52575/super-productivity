import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { provideTranslateService } from '@ngx-translate/core';
import {
  AssistantWebAccess,
  AssistantWebBridgeService,
  AssistantWebBridgeStatus,
} from '../../core/assistant-web-bridge/assistant-web-bridge.service';
import { FormlyAssistantWebAccessSettingsComponent } from './formly-assistant-web-access-settings.component';

describe('FormlyAssistantWebAccessSettingsComponent', () => {
  let fixture: ComponentFixture<FormlyAssistantWebAccessSettingsComponent>;
  const access = signal<AssistantWebAccess>({ isEnabled: false, scopes: [], key: '' });
  const status = signal<AssistantWebBridgeStatus>('OFF');
  const bridge = {
    access,
    status,
    setEnabled: jasmine.createSpy('setEnabled'),
    setScope: jasmine.createSpy('setScope'),
    replaceKey: jasmine.createSpy('replaceKey'),
  };
  const el = (): HTMLElement => fixture.nativeElement;

  beforeEach(() => {
    access.set({ isEnabled: false, scopes: [], key: '' });
    status.set('OFF');
    bridge.setScope.calls.reset();
    TestBed.configureTestingModule({
      imports: [FormlyAssistantWebAccessSettingsComponent, NoopAnimationsModule],
      providers: [
        provideTranslateService(),
        { provide: AssistantWebBridgeService, useValue: bridge },
      ],
    });
    fixture = TestBed.createComponent(FormlyAssistantWebAccessSettingsComponent);
    fixture.detectChanges();
  });

  it('shows only the switch while off', () => {
    expect(el().querySelectorAll('mat-checkbox').length).toBe(1);
    expect(el().querySelector('textarea')).toBeNull();
  });

  it('offers the setup command with this key and origin', () => {
    access.set({ isEnabled: true, scopes: [], key: 'sp_web_abc' });
    fixture.detectChanges();

    const command = el().querySelector('textarea')!.value;
    expect(command).toContain('SP_ACCESS_KEY=sp_web_abc');
    expect(command).toContain(`SP_APP_ORIGIN=${location.origin}`);
    expect(command).toContain('/assets/mcp-web-bridge/bridge.cjs');
  });

  it('offers notes only once tasks may be read', () => {
    access.set({ isEnabled: true, scopes: [], key: 'k' });
    fixture.detectChanges();
    const notes = (): HTMLInputElement =>
      el().querySelectorAll<HTMLInputElement>('.scope input')[1];
    expect(notes().disabled).toBe(true);

    access.set({ isEnabled: true, scopes: ['tasks:read'], key: 'k' });
    fixture.detectChanges();
    expect(notes().disabled).toBe(false);
    notes().click();
    expect(bridge.setScope).toHaveBeenCalledWith('tasks:read_notes', true);
  });

  it('marks a blocked connection as an error', () => {
    access.set({ isEnabled: true, scopes: [], key: 'k' });
    status.set('DENIED');
    fixture.detectChanges();
    expect(el().querySelector('.status.is-error')).not.toBeNull();
  });
});
