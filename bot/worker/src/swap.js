// Token swaps on STON.fi, signed by the user in their own wallet (TON Connect).
// The server only builds the transaction from public data: quote from the STON.fi API,
// the user's balance and jetton wallet from TonAPI. It never holds keys or funds.
import { StonApiClient } from '@ston-fi/api';
import { dexFactory, Client } from '@ston-fi/sdk';
import { Address } from '@ton/core';

// The network's own coin is Gram (GRAM; STON.fi and TonAPI name it so); the rest are jettons.
// Only tokens STON.fi marks as the canonical ones (tag default_symbol): fakes with the same
// ticker exist, so users can't pick an arbitrary address.
export const TOKENS = [
  { sym: 'GRAM', name: 'Gram — монета сети TON', addr: 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c', dec: 9, image: 'https://asset.ston.fi/img/EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c/7e9ffa3a3fc433184f7f2dd80b2bb9bfb4371f9d505f33cae81a41b5e0a50107' },
  { sym: 'USDT', name: 'Tether USD₮', addr: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs', dec: 6, image: 'https://asset.ston.fi/img/EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs/1a87edfee9a28b05578853952e5effb8cc30af1e0fb90043aa2ce19dce490849' },
  { sym: 'NOT', name: 'Notcoin', addr: 'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT', dec: 9, image: 'https://asset.ston.fi/img/EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT/c0dcf1d0e16604a22040bed2a5ec97765479fdba99538fa0bb5c243bb6220c5e' },
  { sym: 'DOGS', name: 'Dogs', addr: 'EQCvxJy4eG8hyHBFsZ7eePxrRsUQSFE_jpptRAYBmcG_DOGS', dec: 9, image: 'https://asset.ston.fi/img/EQCvxJy4eG8hyHBFsZ7eePxrRsUQSFE_jpptRAYBmcG_DOGS/b84413017d2b6a57d31daf1281245cb39a59e189a8a107047db39470a08c0c9e' },
  { sym: 'STON', name: 'STON', addr: 'EQA2kCVNwVsil2EM2mB0SkXytxCqQjS4mttjDpnXmwG9T6bO', dec: 9, image: 'https://asset.ston.fi/img/EQA2kCVNwVsil2EM2mB0SkXytxCqQjS4mttjDpnXmwG9T6bO/7c9798ce1e64707fb4cb8f025d4060f66b386ed381b50498e3b88731cedeffe8' },
  { sym: 'tsTON', name: 'Tonstakers TON', addr: 'EQC98_qAmNEptUtPc7W6xdHh_ZHrBUFpw5Ft_IzNU20QAJav', dec: 9, image: 'https://asset.ston.fi/img/EQC98_qAmNEptUtPc7W6xdHh_ZHrBUFpw5Ft_IzNU20QAJav/38f530facb209e4696b8aef17af51df94d16bd879926c517b07d25841da287b7' },
  { sym: 'CATI', name: 'Catizen', addr: 'EQD-cvR0Nz6XAyRBvbhz-abTrRC6sI5tvHvvpeQraV9UAAD7', dec: 9, image: 'https://asset.ston.fi/img/EQD-cvR0Nz6XAyRBvbhz-abTrRC6sI5tvHvvpeQraV9UAAD7/7177e55473596c552cde4be5b94cc222ee229a49347f652303086b336cf188e8' },
  { sym: 'MAJOR', name: 'Major', addr: 'EQCuPm01HldiduQ55xaBF_1kaW_WAUy5DHey8suqzU_MAJOR', dec: 9, image: 'https://asset.ston.fi/img/EQCuPm01HldiduQ55xaBF_1kaW_WAUy5DHey8suqzU_MAJOR/aea6edb39acc18a2958ed78165051844b8d4cec92b860866a25dd7f300a07e50' },
];
const TON = TOKENS[0]; // GRAM, the native coin
const bySym = sym => TOKENS.find(t => t.sym === sym);
const GAS_RESERVE = 50000000n; // 0.05 TON left for the wallet's own fees

export class SwapError extends Error {}

export const tokenList = () => TOKENS.map(t => ({ ...t, raw: Address.parse(t.addr).toRawString() }));

// "1,5" or "1.5" → units as BigInt, at most `dec` decimals
export function toUnits(amount, dec) {
  const s = String(amount).trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) throw new SwapError('Введите сумму числом');
  const [i, f = ''] = s.split('.');
  if (f.length > dec) throw new SwapError(`Не больше ${dec} знаков после запятой`);
  const units = BigInt(i) * 10n ** BigInt(dec) + BigInt((f + '0'.repeat(dec)).slice(0, dec) || '0');
  if (units <= 0n) throw new SwapError('Сумма должна быть больше нуля');
  return units;
}
export function fromUnits(units, dec) {
  const n = BigInt(units), d = 10n ** BigInt(dec);
  const frac = (n % d).toString().padStart(dec, '0').replace(/0+$/, '');
  return (n / d).toString() + (frac ? '.' + frac : '');
}

async function tonapi(path, attempt = 0) {
  const res = await fetch('https://tonapi.io' + path, { headers: { Accept: 'application/json' } });
  if (res.status === 429 && attempt < 2) { await new Promise(r => setTimeout(r, 700 * (attempt + 1))); return tonapi(path, attempt + 1); }
  if (res.status === 404) return null;
  if (!res.ok) throw new SwapError('Сервис блокчейна не ответил, попробуйте ещё раз');
  return res.json();
}

export function parseWallet(address) {
  try { return Address.parse(String(address)); } catch { throw new SwapError('Неверный адрес кошелька'); }
}

// Builds the swap. Returns the quote and the messages for tonConnectUI.sendTransaction.
export async function buildSwap({ offer, ask, amount, wallet, referral, feeBps }) {
  const from = bySym(offer), to = bySym(ask);
  if (!from || !to) throw new SwapError('Этот токен нельзя обменять здесь');
  if (from === to) throw new SwapError('Выберите разные токены');
  const user = parseWallet(wallet);
  const userStr = user.toString({ bounceable: false });
  const units = toUnits(amount, from.dec);

  // Balance and, for a jetton, the user's jetton wallet (the transfer goes from it)
  let offerJettonWallet = null, balance;
  if (from === TON) {
    const acc = await tonapi(`/v2/accounts/${userStr}`);
    balance = BigInt(acc?.balance ?? 0);
  } else {
    const jb = await tonapi(`/v2/accounts/${userStr}/jettons/${from.addr}`);
    balance = BigInt(jb?.balance ?? 0);
    offerJettonWallet = jb?.wallet_address?.address ?? null;
  }
  if (balance < units) throw new SwapError(`Недостаточно ${from.sym}: на кошельке ${fromUnits(balance, from.dec)}`);

  const api = new StonApiClient();
  const ref = referral && feeBps > 0 ? { referralAddress: referral, referralFeeBps: String(feeBps) } : {};
  let sim;
  try {
    sim = await api.simulateSwap({ offerAddress: from.addr, askAddress: to.addr, offerUnits: units.toString(), slippageTolerance: '0.01', ...ref });
  } catch (e) {
    throw new SwapError('Для этой пары сейчас нет цены на STON.fi');
  }

  // No TON node needed: every address the builder would look up is passed in
  const { Router, pTON } = dexFactory(sim.router);
  const router = new Client({ endpoint: 'https://toncenter.com/api/v2/jsonRPC' }).open(Router.create(sim.routerAddress));
  const proxyTon = pTON.create(sim.router.ptonMasterAddress);
  const common = {
    userWalletAddress: userStr, offerAmount: sim.offerUnits, minAskAmount: sim.minAskUnits, queryId: Date.now(),
    ...(ref.referralAddress && sim.router.majorVersion >= 2 ? { referralAddress: referral, referralValue: feeBps } : {}),
  };
  let tx;
  if (from === TON) {
    tx = await router.getSwapTonToJettonTxParams({ ...common, proxyTon, askJettonAddress: to.addr, offerJettonWalletAddress: sim.router.ptonWalletAddress, askJettonWalletAddress: sim.askJettonWallet });
  } else if (to === TON) {
    tx = await router.getSwapJettonToTonTxParams({ ...common, proxyTon, offerJettonAddress: from.addr, offerJettonWalletAddress: offerJettonWallet, askJettonWalletAddress: sim.router.ptonWalletAddress });
  } else {
    tx = await router.getSwapJettonToJettonTxParams({ ...common, offerJettonAddress: from.addr, askJettonAddress: to.addr, offerJettonWalletAddress: offerJettonWallet, askJettonWalletAddress: sim.askJettonWallet });
  }

  // TON needed on the wallet: the swap's attached value (includes the offer when selling TON) + reserve
  const tonNeeded = BigInt(tx.value.toString()) + GAS_RESERVE;
  if (from !== TON) {
    const acc = await tonapi(`/v2/accounts/${userStr}`);
    if (BigInt(acc?.balance ?? 0) < tonNeeded) throw new SwapError(`Для комиссии сети нужно ${fromUnits(tonNeeded, 9)} TON на кошельке`);
  } else if (balance < tonNeeded) {
    throw new SwapError(`Не хватает TON на комиссию сети: нужно ${fromUnits(tonNeeded, 9)} TON вместе с суммой обмена`);
  }

  return {
    offer: from.sym, ask: to.sym,
    offerUnits: sim.offerUnits, askUnits: sim.askUnits, minAskUnits: sim.minAskUnits,
    offerAmount: fromUnits(sim.offerUnits, from.dec), askAmount: fromUnits(sim.askUnits, to.dec), minAskAmount: fromUnits(sim.minAskUnits, to.dec),
    priceImpact: Number(sim.priceImpact), swapRate: sim.swapRate,
    networkTon: fromUnits(BigInt(tx.value.toString()) - (from === TON ? units : 0n), 9), // attached gas, mostly returned
    feeBps: common.referralValue ?? 0, router: `${sim.router.majorVersion}.${sim.router.minorVersion}`,
    validUntil: Math.floor(Date.now() / 1000) + 300,
    messages: [{ address: tx.to.toString(), amount: tx.value.toString(), payload: tx.body ? tx.body.toBoc().toString('base64') : undefined }],
  };
}
