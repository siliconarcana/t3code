import { useAtomSet } from "@effect/atom-react";
import { reloginMethodForProvider } from "@lathe/iris-contract/relogin";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";
import { useEffect, useRef, useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import {
  accountDisplayName,
  createClientRequestId,
  PROVIDER_ORDER,
  providerLabel,
} from "../lib/format.ts";
import { addAccountProviderAtom, editAccountIdAtom } from "../state/uiAtoms.ts";

export interface CommandItem {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly keywords: string;
  readonly run: () => Promise<void> | void;
}

interface CommandPaletteProps {
  readonly open: boolean;
  readonly snapshot: GatewaySnapshot | null;
  readonly rpc: IrisRpcClient;
  readonly onClose: () => void;
  readonly onNavigate: (to: string) => void;
  readonly onNotify: (message: string) => void;
}

export function CommandPalette({
  open,
  snapshot,
  rpc,
  onClose,
  onNavigate,
  onNotify,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const setAddingProvider = useAtomSet(addAccountProviderAtom);
  const setEditingAccountId = useAtomSet(editAccountIdAtom);

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
    }
  }, [open]);

  if (!open) return null;

  const commands: Array<CommandItem> = [
    {
      id: "nav-cockpit",
      label: "Go to Cockpit",
      detail: "/",
      keywords: "cockpit home accounts pool",
      run: () => onNavigate("/"),
    },
    {
      id: "nav-routes",
      label: "Go to Routes & Egress",
      detail: "/routes",
      keywords: "routes fallback codex egress relay direct fly",
      run: () => onNavigate("/routes"),
    },
    {
      id: "nav-traffic",
      label: "Go to Traffic & Traces",
      detail: "/traffic",
      keywords: "traffic logs stream traces",
      run: () => onNavigate("/traffic"),
    },
    {
      id: "nav-spend",
      label: "Go to Spend & Runway",
      detail: "/spend",
      keywords: "spend cost runway cap rollup",
      run: () => onNavigate("/spend"),
    },
    {
      id: "nav-machines",
      label: "Go to Machines",
      detail: "/machines",
      keywords: "machines connect lathe tunnels",
      run: () => onNavigate("/machines"),
    },
    {
      id: "nav-settings",
      label: "Go to Settings & Backups",
      detail: "/settings",
      keywords: "settings backups restore import mini",
      run: () => onNavigate("/settings"),
    },
    {
      id: "nav-mini",
      label: "Open /mini Companion",
      detail: "/mini",
      keywords: "mini pwa compact window",
      run: () => onNavigate("/mini"),
    },
    ...PROVIDER_ORDER.map((provider): CommandItem => ({
      id: `add-account-${provider}`,
      label: `Add ${providerLabel(provider)} account`,
      detail: "gateway.addAccount",
      keywords: `add new account sign in api key ${provider} ${providerLabel(provider)}`,
      run: () => {
        setAddingProvider(provider);
        onNavigate("/");
      },
    })),
    {
      id: "ops-backup",
      label: "Take encrypted R2 snapshot now",
      detail: "ops.createBackupSnapshot",
      keywords: "backup snapshot r2 save",
      run: async () => {
        const manifest = await rpc.createBackupSnapshot();
        onNotify(
          `Snapshot saved (${manifest.accountCount} accounts, ${manifest.routeCount} routes)`,
        );
      },
    },
  ];

  for (const account of snapshot?.accounts ?? []) {
    const displayName = accountDisplayName(account);
    const names = account.alias === undefined ? account.name : `${account.name} ${account.alias}`;
    commands.push({
      id: `edit-${account.id}`,
      label: `Edit ${displayName}`,
      detail: "gateway.updateAccount",
      keywords: `edit rename priority api key ${names} ${account.provider}`,
      run: () => {
        setEditingAccountId(account.id);
        onNavigate("/");
      },
    });
    commands.push({
      id: `pin-${account.id}`,
      label: account.pinned ? `Unpin ${displayName}` : `Pin ${displayName}`,
      detail: "gateway.pinAccount",
      keywords: `pin unpin ${names} ${account.provider}`,
      run: async () => {
        await rpc.pinAccount(account.pinned ? null : account.name);
        onNotify(account.pinned ? `Unpinned ${displayName}` : `Pinned ${displayName}`);
      },
    });
    commands.push({
      id: `pause-${account.id}`,
      label: account.disabled ? `Resume ${displayName}` : `Pause ${displayName}`,
      detail: "gateway.setAccountDisabled",
      keywords: `pause resume disable enable ${names}`,
      run: async () => {
        await rpc.setAccountDisabled(account.name, !account.disabled);
        onNotify(account.disabled ? `Resumed ${displayName}` : `Paused ${displayName}`);
      },
    });
    if ((account.resetCredits?.usableNow ?? 0) > 0) {
      commands.push({
        id: `redeem-${account.id}`,
        label: `Redeem 7d reset credit on ${displayName}`,
        detail: `${account.resetCredits?.usableNow ?? 0} usable now`,
        keywords: `redeem reset credit weekly ${names}`,
        run: async () => {
          await rpc.redeemResetCredit({
            requestId: createClientRequestId(),
            accountName: account.name,
            creditKind: "weekly",
          });
          onNotify(`Redeeming 7d reset credit on ${displayName}`);
        },
      });
    }
    if (account.state === "reauthentication_required") {
      commands.push({
        id: `relogin-${account.id}`,
        label: `Start ${providerLabel(account.provider)} sign-in for ${displayName}`,
        detail: "gateway.startRelogin",
        keywords: `relogin sign in auth ${names}`,
        run: async () => {
          await rpc.startRelogin(account.name, reloginMethodForProvider(account.provider));
          onNavigate("/");
          onNotify(`Started ${providerLabel(account.provider)} sign-in for ${displayName}`);
        },
      });
    }
  }

  const normalized = query.trim().toLowerCase();
  const filtered =
    normalized.length === 0
      ? commands.slice(0, 12)
      : commands.filter(
          (item) =>
            item.label.toLowerCase().includes(normalized) ||
            item.keywords.toLowerCase().includes(normalized) ||
            item.detail.toLowerCase().includes(normalized),
        );

  const clampedIndex = Math.min(selectedIndex, Math.max(0, filtered.length - 1));

  const execute = (item: CommandItem) => {
    setQuery("");
    setSelectedIndex(0);
    onClose();
    void Promise.resolve(item.run()).catch((err: unknown) => {
      onNotify(err instanceof Error ? err.message : "Command failed");
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 pt-16 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          setQuery("");
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-label="Command palette"
        className="w-[min(540px,calc(100vw-24px))] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--popover)] text-[var(--popover-foreground)] shadow-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--line)] px-3.5 py-2.5">
          <span className="iris-mono text-[12px] text-[var(--fg-faint)]">⌘K</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setQuery("");
                onClose();
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                setSelectedIndex((idx) => Math.min(filtered.length - 1, idx + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setSelectedIndex((idx) => Math.max(0, idx - 1));
              } else if (event.key === "Enter" && filtered[clampedIndex]) {
                event.preventDefault();
                execute(filtered[clampedIndex]);
              }
            }}
            placeholder="Search accounts, routes, or run a command…"
            className="flex-1 border-0 bg-transparent text-[13.5px] outline-none placeholder:text-[var(--fg-faint)]"
          />
          <button
            type="button"
            className="iris-btn px-2 py-0.5 text-[11.5px]"
            onClick={() => {
              setQuery("");
              onClose();
            }}
          >
            Esc
          </button>
        </div>
        <div className="max-h-80 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-[13px] text-[var(--fg-faint)]">
              No matching commands
            </div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => execute(item)}
                className={`flex w-full items-center justify-between gap-3 rounded-md border-0 px-3 py-2 text-left text-[13px] ${
                  idx === clampedIndex
                    ? "bg-[var(--secondary)] text-[var(--foreground)]"
                    : "bg-transparent text-[var(--fg-soft)] hover:bg-[var(--secondary)]"
                }`}
              >
                <span className="truncate font-medium">{item.label}</span>
                <span className="iris-mono shrink-0 text-[11.5px] text-[var(--fg-faint)]">
                  {item.detail}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
