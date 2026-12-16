import { defineVisual } from "../framework/types";
import meta from "./meta";
import Connections from "./Connections";
import { connectionsSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: connectionsSettings,
  component: Connections,
  about: [
    "Each row is a pool, as our collectors' direct TCP connections to it saw it. Host: who owns the address the connection reached, from the public routing registry and the address ranges cloud and CDN providers publish. A pool behind a CDN or an accelerator shows that front end, not its own servers.",
    "Window scale is a setting the pool's side announces when the connection opens; pools behind the same front end announce the same one, so equal values are a likeness, not proof of a shared operator. Round trip is the kernel's minimum per collection site: an address answering within a few milliseconds of two distant sites is served from many places (anycast).",
    "Addresses, ports and host names are never shown. Connections through a VPN or a relay are not measured: the connection we hold there is to the tunnel or the miner.",
  ],
});
