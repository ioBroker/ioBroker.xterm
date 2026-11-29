import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import { getTerminalTheme, type ThemeType } from '../theme';
import type { ClientMessage } from '../types';
import { SearchBar } from './SearchBar';
import { PasteDialog } from './PasteDialog';
import './TerminalPane.css';

export interface TerminalPaneHandle {
    write: (data: string) => void;
    /** Clear the terminal and replay the content that the server kept while the connection was lost */
    restore: (data: string) => void;
    fit: () => void;
}

interface TerminalPaneProps {
    tabId: string;
    visible: boolean;
    themeType: ThemeType;
    send: (msg: ClientMessage) => void;
}

/** How long to wait for the browser's own paste event after Ctrl+Shift+V before reading the clipboard ourselves */
const NATIVE_PASTE_TIMEOUT_MS = 100;

/**
 * The text that was last copied from a terminal selection. Without the Clipboard API (plain http, iframe of admin)
 * the system clipboard cannot be read, and this is the only thing that a right click can paste. It is only valid as
 * long as the clipboard cannot have changed: as soon as the page loses the focus (the user could copy something in
 * another program or another admin tab) or something else is copied on the page, it is dropped.
 */
let internalClipboard = '';
let ownCopy = false;

window.addEventListener('blur', () => {
    internalClipboard = '';
});
const dropInternalClipboard = (): void => {
    if (!ownCopy) {
        internalClipboard = '';
    }
};
document.addEventListener('copy', dropInternalClipboard, true);
document.addEventListener('cut', dropInternalClipboard, true);

function copyToClipboard(text: string): void {
    internalClipboard = text;
    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else {
        fallbackCopy(text);
    }
}

function fallbackCopy(text: string): void {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ownCopy = true;
    try {
        document.execCommand('copy');
    } finally {
        ownCopy = false;
        document.body.removeChild(ta);
    }
}

/** Read the clipboard. An empty string means that it cannot be read and the user has to paste in the dialog. */
async function readClipboard(): Promise<string> {
    if (navigator.clipboard?.readText) {
        try {
            const text = await navigator.clipboard.readText();
            if (text) {
                return text;
            }
        } catch {
            // Not allowed, e.g. in the iframe of admin without the permission "clipboard-read"
        }
    }
    return internalClipboard;
}

export const TerminalPane = forwardRef<TerminalPaneHandle, TerminalPaneProps>(
    ({ tabId, visible, themeType, send }, ref) => {
        const containerRef = useRef<HTMLDivElement>(null);
        const termRef = useRef<Terminal | null>(null);
        const fitAddonRef = useRef<FitAddon | null>(null);
        const searchAddonRef = useRef<SearchAddon | null>(null);
        const [searchVisible, setSearchVisible] = useState(false);
        const [pasteVisible, setPasteVisible] = useState(false);

        // `term.paste` (unlike sending the raw text) converts the line breaks and respects the bracketed paste mode,
        // exactly like a paste with the keyboard
        const pasteFromClipboard = useCallback((): void => {
            void readClipboard().then(text => {
                if (text && termRef.current) {
                    termRef.current.paste(text);
                } else {
                    setPasteVisible(true);
                }
            });
        }, []);

        useImperativeHandle(ref, () => ({
            write: (data: string) => {
                termRef.current?.write(data);
            },
            restore: (data: string) => {
                const term = termRef.current;
                if (!term) {
                    return;
                }
                // `reset` also clears the scrollback, so the replayed content is not doubled
                term.reset();
                term.clear();
                if (data) {
                    term.write(data);
                }
            },
            fit: () => {
                if (fitAddonRef.current && containerRef.current?.offsetParent !== null) {
                    fitAddonRef.current.fit();
                }
            },
        }));

        // Initialize terminal
        useEffect(() => {
            if (!containerRef.current) {
                return;
            }

            const term = new Terminal({
                cursorBlink: true,
                cursorStyle: 'block',
                scrollback: 5000,
                fontSize: 14,
                fontFamily: 'Consolas, "Courier New", monospace',
                allowProposedApi: true,
                theme: getTerminalTheme(themeType),
            });

            const fitAddon = new FitAddon();
            const searchAddon = new SearchAddon();
            const webLinksAddon = new WebLinksAddon();

            term.loadAddon(fitAddon);
            term.loadAddon(searchAddon);
            term.loadAddon(webLinksAddon);

            term.open(containerRef.current);

            // Try WebGL
            try {
                const webglAddon = new WebglAddon();
                webglAddon.onContextLoss(() => webglAddon.dispose());
                term.loadAddon(webglAddon);
            } catch {
                // fallback to default renderer
            }

            fitAddon.fit();

            // Send keystrokes to PTY
            term.onData(data => {
                send({ method: 'key', tabId, key: data });
            });

            // Copy on select
            term.onSelectionChange(() => {
                const selected = term.getSelection();
                if (selected.length) {
                    copyToClipboard(selected);
                }
            });

            // The browser's own paste (Ctrl+Shift+V is "paste as plain text") always brings the current content of
            // the clipboard, also without the Clipboard API. xterm.js handles it itself; here it is only noticed.
            const container = containerRef.current;
            let nativePasteSeen = false;
            let pasteFallbackTimer: ReturnType<typeof setTimeout> | null = null;
            const onNativePaste = (): void => {
                nativePasteSeen = true;
            };
            container.addEventListener('paste', onNativePaste, true);

            // Keyboard shortcuts
            term.attachCustomKeyEventHandler(e => {
                if (e.type !== 'keydown' || !e.ctrlKey || !e.shiftKey) {
                    return true;
                }
                if (e.key === 'F') {
                    setSearchVisible(true);
                    return false;
                }
                if (e.key === 'V') {
                    // Returning false without preventDefault lets the browser paste. Only if it does not (no paste
                    // event follows), the clipboard is read here or the dialog is shown.
                    nativePasteSeen = false;
                    if (pasteFallbackTimer) {
                        clearTimeout(pasteFallbackTimer);
                    }
                    pasteFallbackTimer = setTimeout(() => {
                        pasteFallbackTimer = null;
                        if (!nativePasteSeen) {
                            pasteFromClipboard();
                        }
                    }, NATIVE_PASTE_TIMEOUT_MS);
                    return false;
                }
                return true;
            });

            termRef.current = term;
            fitAddonRef.current = fitAddon;
            searchAddonRef.current = searchAddon;

            // Send initial size
            send({ method: 'resize', tabId, cols: term.cols, rows: term.rows });

            return () => {
                if (pasteFallbackTimer) {
                    clearTimeout(pasteFallbackTimer);
                }
                container.removeEventListener('paste', onNativePaste, true);
                term.dispose();
                termRef.current = null;
                fitAddonRef.current = null;
                searchAddonRef.current = null;
            };
            // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [tabId]);

        // Update theme dynamically
        useEffect(() => {
            if (termRef.current) {
                termRef.current.options.theme = getTerminalTheme(themeType);
            }
        }, [themeType]);

        // Right-click paste
        useEffect(() => {
            const container = containerRef.current;
            if (!container) {
                return;
            }

            const handler = (event: MouseEvent): void => {
                event.preventDefault();
                pasteFromClipboard();
            };

            container.addEventListener('contextmenu', handler);
            return () => container.removeEventListener('contextmenu', handler);
        }, [pasteFromClipboard]);

        // Fit on visibility change
        useEffect(() => {
            if (visible && fitAddonRef.current && termRef.current) {
                // Delay to let the container become visible first
                const timer = setTimeout(() => {
                    fitAddonRef.current?.fit();
                    termRef.current?.focus();
                    if (termRef.current) {
                        send({ method: 'resize', tabId, cols: termRef.current.cols, rows: termRef.current.rows });
                    }
                }, 50);
                return () => clearTimeout(timer);
            }
        }, [visible, tabId, send]);

        // Window resize
        useEffect(() => {
            let timer: ReturnType<typeof setTimeout> | null = null;

            const handler = (): void => {
                if (timer) {
                    clearTimeout(timer);
                }
                timer = setTimeout(() => {
                    timer = null;
                    if (visible && fitAddonRef.current && termRef.current) {
                        fitAddonRef.current.fit();
                        send({ method: 'resize', tabId, cols: termRef.current.cols, rows: termRef.current.rows });
                    }
                }, 150);
            };

            window.addEventListener('resize', handler);
            return () => {
                window.removeEventListener('resize', handler);
                if (timer) {
                    clearTimeout(timer);
                }
            };
        }, [visible, tabId, send]);

        const handlePaste = useCallback((text: string) => {
            setPasteVisible(false);
            if (text) {
                termRef.current?.paste(text);
            }
            termRef.current?.focus();
        }, []);

        const handleSearchClose = useCallback(() => {
            setSearchVisible(false);
            searchAddonRef.current?.clearDecorations();
            termRef.current?.focus();
        }, []);

        return (
            <div
                className="terminal-pane"
                style={{ display: visible ? 'flex' : 'none' }}
            >
                {searchVisible && searchAddonRef.current && (
                    <SearchBar
                        searchAddon={searchAddonRef.current}
                        onClose={handleSearchClose}
                    />
                )}
                {pasteVisible && (
                    <PasteDialog
                        onPaste={handlePaste}
                        onClose={() => {
                            setPasteVisible(false);
                            termRef.current?.focus();
                        }}
                    />
                )}
                <div
                    ref={containerRef}
                    className="terminal-container"
                />
            </div>
        );
    },
);

TerminalPane.displayName = 'TerminalPane';
