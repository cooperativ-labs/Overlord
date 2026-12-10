import { validateHeaderName } from 'node:http';
import { BlockList, isIP } from 'node:net';
import type { Request, Response } from 'express';

const splitList = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);

export const trustedProxyIpHeaders = splitList(process.env.OVERLORD_TRUSTED_PROXY_IP_HEADERS).map(
  name => name.toLowerCase()
);
const trustedPeers = new BlockList();

if (trustedProxyIpHeaders.length > 0) {
  trustedProxyIpHeaders.forEach(name => validateHeaderName(name));
  const peers = splitList(process.env.OVERLORD_TRUSTED_PROXY_IP_RANGES);
  if (peers.length === 0) {
    throw new Error('OVERLORD_TRUSTED_PROXY_IP_RANGES is required when trusting auth IP headers');
  }
  for (const peer of peers) {
    const [address = '', prefix, extra] = peer.split('/');
    const version = isIP(address);
    const family = version === 6 ? 'ipv6' : 'ipv4';
    if (!version || extra !== undefined || (prefix !== undefined && !/^[1-9]\d*$/.test(prefix))) {
      throw new Error('OVERLORD_TRUSTED_PROXY_IP_RANGES must contain IP addresses or CIDR ranges');
    }
    if (prefix === undefined) trustedPeers.addAddress(address, family);
    else trustedPeers.addSubnet(address, Number(prefix), family);
  }
}

export function withTrustedAuthProxy(handler: (req: Request, res: Response) => Promise<void>) {
  if (trustedProxyIpHeaders.length === 0) return handler;

  return (req: Request, res: Response) => {
    const peer = req.socket.remoteAddress;
    const trusted = peer && trustedPeers.check(peer, isIP(peer) === 6 ? 'ipv6' : 'ipv4');
    for (const name of trustedProxyIpHeaders) {
      const value = req.headers[name];
      // Only accept a single address supplied by the immediate proxy. It must overwrite
      // this header on ingress, including when a client sent a value of its own.
      if (!trusted || typeof value !== 'string' || !isIP(value)) delete req.headers[name];
    }
    return handler(req, res);
  };
}
