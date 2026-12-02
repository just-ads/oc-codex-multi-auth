// The preview only needs the GUI registration tokens and the quota RPC descriptor.
export const Slot = Symbol("Slot");
export const Panel = Symbol("Panel");
export const Plugin = { define: (plugin) => plugin };
export const Rpc = { define: (rpc) => rpc };
