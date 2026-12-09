import * as vscode from 'vscode';
import * as crypto from 'crypto';

export type PanelMessage =
  | { type: 'ready' }
  | { type: 'new'; slot: number }
  | { type: 'newBest' }
  | { type: 'focus'; termId: string }
  | { type: 'move'; termId: string; slot: number }
  | { type: 'compact'; termId: string }
  | { type: 'link'; termId: string; slot: number | null }
  | { type: 'setup' }
  | { type: 'refresh' }
  | { type: 'addAccount' };

/** Sidebar webview. Renders whatever state the extension posts; all logic stays in the extension. */
export class PanelProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'claudeManager.panel';
  private view?: vscode.WebviewView;
  private lastState: unknown = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (m: PanelMessage) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
    view.webview.html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
    view.webview.onDidReceiveMessage((m: PanelMessage) => {
      if (m.type === 'ready' && this.lastState) view.webview.postMessage(this.lastState);
      else this.onMessage(m);
    });
    view.onDidDispose(() => { this.view = undefined; });
  }

  get visible(): boolean {
    return !!this.view && this.view.visible;
  }

  update(state: unknown): void {
    this.lastState = state;
    this.view?.webview.postMessage(state);
  }
}
