import type { ProviderId } from "@lathe/iris-contract/status";
import * as Atom from "effect/reactivity/Atom";

export const addAccountProviderAtom = Atom.keepAlive(Atom.make<ProviderId | null>(null));

export const editAccountIdAtom = Atom.keepAlive(Atom.make<string | null>(null));
