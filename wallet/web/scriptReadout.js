// Kaspa opcode names for the wallet's script readout.
// One entry per byte, taken from the covenant atlas (overlay name when present).
// This names a script. It does not build a spend.

import { witnessReport } from '../../frontend/src/lib/scriptWitness.js';

export const OPCODE_NAMES = ["OpFalse","OpData1","OpData2","OpData3","OpData4","OpData5","OpData6","OpData7","OpData8","OpData9","OpData10","OpData11","OpData12","OpData13","OpData14","OpData15","OpData16","OpData17","OpData18","OpData19","OpData20","OpData21","OpData22","OpData23","OpData24","OpData25","OpData26","OpData27","OpData28","OpData29","OpData30","OpData31","OpData32","OpData33","OpData34","OpData35","OpData36","OpData37","OpData38","OpData39","OpData40","OpData41","OpData42","OpData43","OpData44","OpData45","OpData46","OpData47","OpData48","OpData49","OpData50","OpData51","OpData52","OpData53","OpData54","OpData55","OpData56","OpData57","OpData58","OpData59","OpData60","OpData61","OpData62","OpData63","OpData64","OpData65","OpData66","OpData67","OpData68","OpData69","OpData70","OpData71","OpData72","OpData73","OpData74","OpData75","OpPushData1","OpPushData2","OpPushData4","Op1Negate","OpReserved","OpTrue","Op2","Op3","Op4","Op5","Op6","Op7","Op8","Op9","Op10","Op11","Op12","Op13","Op14","Op15","Op16","OpNop","OpVer","OpIf","OpNotIf","OpVerIf","OpVerNotIf","OpElse","OpEndIf","OpVerify","OpReturn","OpToAltStack","OpFromAltStack","Op2Drop","Op2Dup","Op3Dup","Op2Over","Op2Rot","Op2Swap","OpIfDup","OpDepth","OpDrop","OpDup","OpNip","OpOver","OpPick","OpRoll","OpRot","OpSwap","OpTuck","OpCat","OpSubstr","OpLeft","OpRight","OpSize","OpInvert","OpAnd","OpOr","OpXor","OpEqual","OpEqualVerify","OpReserved1","OpReserved2","Op1Add","Op1Sub","Op2Mul","Op2Div","OpNegate","OpAbs","OpNot","Op0NotEqual","OpAdd","OpSub","OpMul","OpDiv","OpMod","OpLShift","OpRShift","OpBoolAnd","OpBoolOr","OpNumEqual","OpNumEqualVerify","OpNumNotEqual","OpLessThan","OpGreaterThan","OpLessThanOrEqual","OpGreaterThanOrEqual","OpMin","OpMax","OpWithin","OpZkPrecompile","OpBlake2bWithKey","OpSHA256","OpCheckMultiSigECDSA","OpBlake2b","OpCheckSigECDSA","OpCheckSig","OpCheckSigVerify","OpCheckMultiSig","OpCheckMultiSigVerify","OpCheckLockTimeVerify","OpCheckSequenceVerify","OpTxVersion","OpTxInputCount","OpTxOutputCount","OpTxLockTime","OpTxSubnetId","OpTxGas","OpTxPayloadSubstr","OpTxInputIndex","OpOutpointTxId","OpOutpointIndex","OpTxInputScriptSigSubstr","OpTxInputSeq","OpTxInputAmount","OpTxInputSpk","OpTxInputDaaScore","OpTxInputIsCoinbase","OpTxOutputAmount","OpTxOutputSpk","OpTxPayloadLen","OpTxInputSpkLen","OpTxInputSpkSubstr","OpTxOutputSpkLen","OpTxOutputSpkSubstr","OpTxInputScriptSigLen","OpUnknown202","OpAuthOutputCount","OpAuthOutputIdx","OpNum2Bin","OpBin2Num","OpInputCovenantId","OpCovInputCount","OpCovInputIdx","OpCovOutputCount","OpCovOutputIdx","OpChainblockSeqCommit","OpOutputCovenantId","OpOutputAuthorizingInput","OpCheckSigFromStack","OpCheckSigFromStackECDSA","OpBlake3","OpBlake3WithKey","OpUnknown219","OpUnknown220","OpUnknown221","OpUnknown222","OpUnknown223","OpUnknown224","OpUnknown225","OpUnknown226","OpUnknown227","OpUnknown228","OpUnknown229","OpUnknown230","OpUnknown231","OpUnknown232","OpUnknown233","OpUnknown234","OpUnknown235","OpUnknown236","OpUnknown237","OpUnknown238","OpUnknown239","OpUnknown240","OpUnknown241","OpUnknown242","OpUnknown243","OpUnknown244","OpUnknown245","OpUnknown246","OpUnknown247","OpUnknown248","OpUnknown249","OpSmallInteger","OpPubKeys","OpUnknown252","OpPubKeyHash","OpPubKey","OpInvalidOpCode"];

export const OPCODE_EXECUTABLE = [true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,false,false,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,false,false,true,true,true,true,true,true,true,true,true,true,true,false,false,true,true,true,true,true,true,true,true,true,false,false,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,false,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false];

function cleanHex(scriptHex) {
  const hex = String(scriptHex || '').trim().toLowerCase().replace(/^0x/, '').replace(/\s+/g, '');
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  return hex;
}

function bytesOf(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function step(byte, label) {
  return { byte, label };
}

/** Walk a script the way the engine does. A cut-off push returns ok: false. */
export function readScript(scriptHex) {
  const hex = cleanHex(scriptHex);
  if (hex == null) return { ok: false, steps: [] };
  const bytes = bytesOf(hex);
  const steps = [];
  let i = 0;
  while (i < bytes.length) {
    const op = bytes[i];
    if (op >= 1 && op <= 0x4b) {
      if (i + 1 + op > bytes.length) return { ok: false, steps };
      steps.push(step(op, 'Push(' + op + ')'));
      i += 1 + op;
      continue;
    }
    if (op === 0x4c || op === 0x4d || op === 0x4e) {
      const width = op === 0x4c ? 1 : op === 0x4d ? 2 : 4;
      if (i + 1 + width > bytes.length) return { ok: false, steps };
      let n = 0;
      for (let b = 0; b < width; b += 1) n |= bytes[i + 1 + b] << (8 * b);
      if (i + 1 + width + n > bytes.length) return { ok: false, steps };
      const title = op === 0x4c ? 'PushData1' : op === 0x4d ? 'PushData2' : 'PushData4';
      steps.push(step(op, title + '(' + n + ')'));
      i += 1 + width + n;
      continue;
    }
    const name = OPCODE_NAMES[op] || ('byte ' + op.toString(16).padStart(2, '0'));
    const label = OPCODE_EXECUTABLE[op] ? name : name + ' (not executable)';
    steps.push(step(op, label));
    i += 1;
  }
  return { ok: true, steps };
}

const SCHNORR = /^20[0-9a-f]{64}ac$/;
const ECDSA = /^21[0-9a-f]{66}ac$/;
const COVENANT = /^aa20[0-9a-f]{64}87$/;

/** Classify a locking script and name every opcode in it. */
export function describeLockingScript(scriptHex) {
  const present = String(scriptHex || '').trim().length > 0;
  const hex = cleanHex(scriptHex);
  const read = hex == null ? { ok: false, steps: [] } : readScript(hex);
  let kind = 'script';
  let title = 'Script';
  if (hex && SCHNORR.test(hex)) {
    kind = 'schnorr';
    title = 'Schnorr key';
  } else if (hex && ECDSA.test(hex)) {
    kind = 'ecdsa';
    title = 'ECDSA key';
  } else if (hex && COVENANT.test(hex)) {
    kind = 'covenant';
    title = 'Covenant';
  }
  const line = read.steps.map((item) => item.label).join(' ');
  const readable = Boolean(hex) && read.ok;
  const witness = readable ? witnessReport(hex) : null;
  return {
    kind,
    title,
    present,
    hex: hex || '',
    bytes: hex ? hex.length / 2 : 0,
    fitsElement: Boolean(hex) && hex.length / 2 <= 520,
    witness,
    ok: readable,
    line,
    displayLine: !present
      ? ''
      : readable
        ? line
        : (hex ? `${line ? `${line}. ` : ''}Script is cut off` : 'Script is not even hex'),
    steps: read.steps,
  };
}
