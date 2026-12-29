/** The few parts of the browser's interface for extensions that this one uses. */
declare namespace chrome {
  interface Happening<F extends (...a: any[]) => unknown> {
    addListener(f: F): void;
    removeListener(f: F): void;
  }
  namespace runtime {
    interface Sender {
      readonly id?: string;
      readonly url?: string;
      readonly tab?: tabs.Tab;
    }
    const lastError: { readonly message?: string } | undefined;
    const onMessage: Happening<(message: any, sender: Sender, answer: (a: unknown) => void) => boolean | void>;
    const onInstalled: Happening<(d: { readonly reason: string }) => void>;
    const onStartup: Happening<() => void>;
    function sendMessage(message: unknown): Promise<any>;
    function getURL(path: string): string;
    function getManifest(): { readonly version: string };
    function getPlatformInfo(): Promise<{ readonly os: string }>;
    function getContexts(filter: { contextTypes: string[] }): Promise<unknown[]>;
    function openOptionsPage(): Promise<void>;
  }
  namespace tabs {
    interface Tab {
      readonly id?: number;
      readonly windowId: number;
      readonly active: boolean;
      readonly url?: string;
      readonly title?: string;
    }
    const onActivated: Happening<(i: { readonly tabId: number; readonly windowId: number }) => void>;
    function query(q: { active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
    function get(id: number): Promise<Tab>;
    function create(o: { url: string; active?: boolean }): Promise<Tab>;
    function update(id: number, o: { url?: string; active?: boolean }): Promise<Tab>;
    function captureVisibleTab(windowId: number, o: { format: 'png' }): Promise<string>;
  }
  namespace scripting {
    interface Target {
      readonly tabId: number;
      readonly documentIds?: string[];
    }
    interface Result<T> {
      readonly documentId: string;
      readonly result?: T;
    }
    function executeScript<A extends unknown[], T>(o: { target: Target; func: (...a: A) => T; args?: A } | { target: Target; files: string[] }): Promise<Array<Result<Awaited<T>>>>;
  }
  namespace storage {
    interface Area {
      get(keys: string | string[]): Promise<Record<string, any>>;
      set(values: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: Area;
    const session: Area;
    const onChanged: Happening<(changes: Record<string, { readonly newValue?: any }>, area: string) => void>;
  }
  namespace alarms {
    interface Alarm {
      readonly name: string;
    }
    const onAlarm: Happening<(a: Alarm) => void>;
    function create(name: string, o: { when?: number; delayInMinutes?: number; periodInMinutes?: number }): Promise<void>;
    function get(name: string): Promise<Alarm | undefined>;
    function clear(name: string): Promise<boolean>;
  }
  namespace notifications {
    const onClicked: Happening<(id: string) => void>;
    const onButtonClicked: Happening<(id: string, button: number) => void>;
    function create(id: string, o: { type: 'basic'; iconUrl: string; title: string; message: string; requireInteraction?: boolean; buttons?: Array<{ title: string }> }): Promise<string>;
    function clear(id: string): Promise<boolean>;
  }
  namespace action {
    function setBadgeText(o: { text: string }): Promise<void>;
    function setBadgeBackgroundColor(o: { color: string }): Promise<void>;
  }
  namespace permissions {
    function request(p: { origins: string[] }): Promise<boolean>;
    function remove(p: { origins: string[] }): Promise<boolean>;
  }
  namespace dom {
    function openOrClosedShadowRoot(e: HTMLElement): ShadowRoot | null;
  }
}
