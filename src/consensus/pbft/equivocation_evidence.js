'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md.

const ValidatorIdentity = require('../../validators/identity.js');
const eq = require('../equivocation_header.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

const MAX_EVIDENCE_PER_SIGNER = 16;
const MAX_CANDIDATES_PER_SIGNER = 4;
const evidenceStores = new WeakMap();

function canonical(candidate) {
    return eq.buildEquivCanonical(eq.ENGINE_TAGS.CONFIG, candidate.seq, candidate.view,
        String(candidate.height) + '|' + candidate.digest);
}

function pairKey(first, second) {
    const digests = [first.digest, second.digest].sort();
    return first.seq + ':' + first.view + ':' + first.height + ':' + digests.join(':');
}

function evidenceRow(first, second) {
    const ordered = first.digest < second.digest ? [first, second] : [second, first];
    const canonicalA = canonical(ordered[0]);
    const canonicalB = canonical(ordered[1]);
    return {
        capability: 'config',
        offender_pubkey: first.signer,
        seq: first.seq,
        view: first.view,
        height: first.height,
        digest_a: ordered[0].digest,
        digest_b: ordered[1].digest,
        msg_a: Buffer.from(canonicalA, 'utf8').toString('base64url'),
        sig_a: ordered[0].sig,
        msg_b: Buffer.from(canonicalB, 'utf8').toString('base64url'),
        sig_b: ordered[1].sig
    };
}

function sameEquivocationScope(first, second) {
    return first && second && first.signer === second.signer &&
        first.seq === second.seq && first.view === second.view &&
        first.height === second.height && first.digest !== second.digest;
}

class ConfigEquivocationEvidenceStore {
    constructor(maxRowsPerSigner = MAX_EVIDENCE_PER_SIGNER) {
        this.maxRowsPerSigner = maxRowsPerSigner;
        this.rowsBySigner = new Map();
    }

    record(first, second) {
        if (!sameEquivocationScope(first, second)) return false;
        const key = pairKey(first, second);
        let rows = this.rowsBySigner.get(first.signer);
        if (rows && (rows.some(entry => entry.key === key) ||
                rows.length >= this.maxRowsPerSigner)) return false;
        const canonicalA = canonical(first);
        const canonicalB = canonical(second);
        if (!ValidatorIdentity.verify(canonicalA, first.sig, first.signer) ||
                !ValidatorIdentity.verify(canonicalB, second.sig, second.signer)) return false;

        if (!rows) {
            rows = [];
            this.rowsBySigner.set(first.signer, rows);
        }
        rows.push({ key, row: evidenceRow(first, second) });
        return true;
    }

    exportRows() {
        const exported = [];
        for (const rows of this.rowsBySigner.values()) {
            for (const entry of rows) exported.push({ ...entry.row });
        }
        return exported;
    }
}

function candidateFromEnvelope(self, envelope, context) {
    const data = envelope && envelope.data;
    if (!data || !context || !Number.isSafeInteger(context.seq) || context.seq <= 0 ||
            !Number.isSafeInteger(context.view) || context.view < 0 ||
            !Number.isSafeInteger(context.height) || context.height < 0 ||
            typeof context.digest !== 'string' || !/^[0-9a-f]{64}$/i.test(context.digest)) return null;
    const resolvedSigner = self.resolveSenderPubkey(envelope);
    const signer = typeof resolvedSigner === 'string' ? resolvedSigner.toLowerCase() : null;
    if (!signer || !/^[0-9a-f]{64}$/.test(signer) || typeof data.equiv_pubkey !== 'string' ||
            data.equiv_pubkey.toLowerCase() !== signer ||
            typeof data.equiv_sig !== 'string' || !/^[0-9a-f]{128}$/i.test(data.equiv_sig)) return null;
    return {
        signer,
        seq: context.seq,
        view: context.view,
        height: context.height,
        digest: context.digest.toLowerCase(),
        sig: data.equiv_sig.toLowerCase()
    };
}

function storeFor(self) {
    if (!evidenceStores.has(self))
        evidenceStores.set(self, new ConfigEquivocationEvidenceStore());
    return evidenceStores.get(self);
}

function recordPair(self, first, second) {
    const recorded = storeFor(self).record(first, second);
    if (recorded) {
        logger.warn('PBFT_EQUIVOCATION_EVIDENCE seq=' + first.seq + ' view=' + first.view +
            ' height=' + first.height + ' offender=' + first.signer);
    }
    return recorded;
}

const evidencePart = {
    observeConfigEquivVote(proposal, envelope, digest) {
        if (!proposal) return false;
        const candidate = candidateFromEnvelope(this, envelope, {
            seq: envelope && envelope.data && envelope.data.seq,
            view: proposal.view,
            height: proposal.btcBlockHeight,
            digest
        });
        if (!candidate) return false;
        if (!proposal.equivocationCandidates) proposal.equivocationCandidates = new Map();
        let candidates = proposal.equivocationCandidates.get(candidate.signer);
        if (!candidates) {
            candidates = new Map();
            proposal.equivocationCandidates.set(candidate.signer, candidates);
        }
        let recorded = false;
        for (const prior of candidates.values()) {
            if (prior.digest !== candidate.digest)
                recorded = recordPair(this, prior, candidate) || recorded;
        }
        candidates.delete(candidate.digest);
        while (candidates.size >= MAX_CANDIDATES_PER_SIGNER) {
            candidates.delete(candidates.keys().next().value);
        }
        candidates.set(candidate.digest, candidate);
        return recorded;
    },

    observeHeldConfigEquivocation(firstEnvelope, secondEnvelope) {
        const firstData = firstEnvelope && firstEnvelope.data;
        const secondData = secondEnvelope && secondEnvelope.data;
        if (!firstData || !secondData) return false;
        const first = candidateFromEnvelope(this, firstEnvelope, {
            seq: firstData.seq, view: firstData.view,
            height: firstData.btcBlockHeight, digest: firstData.configDigest
        });
        const second = candidateFromEnvelope(this, secondEnvelope, {
            seq: secondData.seq, view: secondData.view,
            height: secondData.btcBlockHeight, digest: secondData.configDigest
        });
        return recordPair(this, first, second);
    },

    exportConfigEquivocationEvidence() {
        const store = evidenceStores.get(this);
        return store ? store.exportRows() : [];
    }
};

Object.defineProperties(evidencePart, {
    ConfigEquivocationEvidenceStore: { value: ConfigEquivocationEvidenceStore },
    MAX_EVIDENCE_PER_SIGNER: { value: MAX_EVIDENCE_PER_SIGNER }
});

module.exports = evidencePart;
