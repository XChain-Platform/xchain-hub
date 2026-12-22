'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md.

const gateRegistry = require('../gate_registry.js');
const { getLogger } = require('../../observability');
const { noteDrop } = require('../diagnostics');
const logger = getLogger();
const CERTIFIED_VIEW_GATE =
    'consensus/pbft/future_view_activation.PBFT_CERTIFIED_VIEW_ACTIVATION';
const MAX_VIEW_SKEW = 100;
const MAX_HELD_PER_SIGNER = 64;
// Bucket ownership makes sequence records expire with tally deletion, pruning
// and stop() clearing the vote pools, without retaining a second set of views.
const viewChangeSequences = new WeakMap();

function isCertifiedViewRatified(network) {
    return gateRegistry.activeAt(CERTIFIED_VIEW_GATE, network, null,
        gateRegistry.UNARMED - 1, null);
}

function isCertifiedViewActive(blockHeight, network) {
    return Number.isSafeInteger(blockHeight) && isCertifiedViewRatified(network) &&
        gateRegistry.activeAt(CERTIFIED_VIEW_GATE, network, null, blockHeight, null);
}

function votersForSequence(voters, seq) {
    const sequences = viewChangeSequences.get(voters);
    return new Set(sequences ? [...sequences].filter(([voter, namedSeq]) =>
        voters.has(voter) && namedSeq === seq).map(([voter]) => voter) : []);
}

function initialize(self) {
    if (!self.quorumViews) self.quorumViews = new Map();
    if (!self.certifiedViews) self.certifiedViews = new Map();
    if (!self.futurePrePrepares) self.futurePrePrepares = new Map();
}

function remember(map, key, proof) {
    map.delete(key);
    const owned = [];
    for (const [heldKey, entry] of map) {
        if (entry.signer === proof.signer) owned.push(heldKey);
    }
    while (owned.length >= MAX_HELD_PER_SIGNER) map.delete(owned.shift());
    map.set(key, proof);
}

module.exports = {
    recordViewChangeSequence(voters, voter, seq) {
        if (!viewChangeSequences.has(voters)) viewChangeSequences.set(voters, new Map());
        viewChangeSequences.get(voters).set(voter, seq);
    },

    hasViewChangeSequenceQuorum(seq, view, context) {
        const pubkeys = this.pendingViewChangePubkeys.get(view);
        const matchingPubkeys = votersForSequence(pubkeys, seq);
        // A keyed pool must not fall back to sender aliases when none of its
        // signing keys still names this sequence.
        if (pubkeys && pubkeys.size && !matchingPubkeys.size) return false;
        return this.quorumMet(context,
            votersForSequence(this.pendingViewChanges.get(view), seq),
            matchingPubkeys);
    },

    isViewCertified(seq, view) {
        initialize(this);
        const quorum = this.quorumViews.get(seq);
        if (quorum && view < quorum.view) return false;
        return view === 0 || (quorum && view === quorum.view) ||
            this.certifiedViews.has(seq + ':' + view);
    },

    pruneFuturePrePrepares(now = Date.now()) {
        initialize(this);
        for (const [key, entry] of this.futurePrePrepares) {
            const quorum = this.quorumViews.get(entry.seq);
            if (entry.expiresAt <= now || entry.seq <= this.lastAppliedSeq ||
                entry.view < (quorum === undefined ? 0 : quorum.view)) {
                this.futurePrePrepares.delete(key);
            }
        }
        for (const map of [this.certifiedViews, this.quorumViews]) {
            for (const [key, proof] of map) {
                if (proof.seq <= this.lastAppliedSeq) map.delete(key);
            }
        }
    },

    // Called only after snapshot and leader validation, before opening or voting.
    holdUncertifiedPrePrepare(envelope, memberPubkeys) {
        const { seq, view, btcBlockHeight, configDigest } = envelope.data;
        if (!isCertifiedViewActive(btcBlockHeight, this.hub && this.hub.network)) return false;
        this.pruneFuturePrePrepares();
        if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(view) ||
            view < 0 || view > this.view + MAX_VIEW_SKEW) {
            noteDrop({ reason: 'view_out_of_range', phase: 'preprepare', round: seq,
                sender: envelope.sender, envelope, view });
            return true;
        }
        const quorum = this.quorumViews.get(seq);
        if (quorum !== undefined && view < quorum.view) {
            noteDrop({ reason: 'stale_view', phase: 'preprepare', round: seq,
                sender: envelope.sender, envelope, view, certified_view: quorum.view });
            return true;
        }
        if (this.isViewCertified(seq, view)) return false;

        // Never let a registered non-leader consume any hold capacity. Use the
        // pinned population, including when it differs from the live registry.
        if (!this.leaderIdentityOk(seq, view, envelope, memberPubkeys)) {
            noteDrop({ reason: 'wrong_leader', phase: 'preprepare', round: seq,
                sender: envelope.sender, envelope, view });
            return true;
        }
        const signer = this.resolveSenderPubkey(envelope);
        if (!signer) {
            noteDrop({ reason: 'no_signer_key', phase: 'preprepare', round: seq,
                sender: envelope.sender, envelope, view });
            return true;
        }
        const key = seq + ':' + view + ':' + signer;
        const existing = this.futurePrePrepares.get(key);
        if (existing) {
            if (existing.digest !== configDigest) {
                this.observeHeldConfigEquivocation(existing.envelope, envelope);
                noteDrop({ reason: 'digest_mismatch', phase: 'preprepare', round: seq,
                    sender: envelope.sender, envelope, view,
                    incoming_digest: configDigest, expected_digest: existing.digest });
                existing.envelope = null;
            }
            return true;
        }

        // A signer's aliases share one FIFO; another signer's entries are never
        // candidates for eviction, even when the sender leads many sequences.
        const owned = [];
        for (const [heldKey, entry] of this.futurePrePrepares) {
            if (entry.signer === signer) owned.push(heldKey);
        }
        while (owned.length >= MAX_HELD_PER_SIGNER) this.futurePrePrepares.delete(owned.shift());
        this.futurePrePrepares.set(key, {
            seq, view, signer, digest: configDigest, envelope,
            expiresAt: Date.now() + this.timeout
        });
        noteDrop({ reason: 'held_uncertified_view', phase: 'preprepare', round: seq,
            sender: envelope.sender, envelope, view });
        return true;
    },

    certifyView(seq, view, talliedQuorum = false) {
        initialize(this);
        const leader = this.leaderAt(seq, view, this.memberPubkeysForSeq(seq));
        if (!leader) return Promise.resolve(false);
        const signer = leader.pubkey ? leader.pubkey.toLowerCase() : leader.addr;
        const proof = { seq, view, signer };
        // Only a locally tallied quorum for this sequence establishes a stale-view floor.
        // NEW_VIEW grants an exact-view release and cannot supersede it.
        if (talliedQuorum) {
            const quorum = this.quorumViews.get(seq);
            if (!quorum || view > quorum.view) remember(this.quorumViews, seq, proof);
        }
        remember(this.certifiedViews, seq + ':' + view, proof);
        this.pruneFuturePrePrepares();
        const replays = [];
        for (const [key, entry] of this.futurePrePrepares) {
            if (entry.seq !== seq || entry.view !== view) continue;
            this.futurePrePrepares.delete(key);
            if (!entry.envelope) continue;
            replays.push(this.handlePrePrepare(entry.envelope).then(() => true, err => {
                logger.error('Consensus: held PRE_PREPARE replay failed: ' + err.message);
                return false;
            }));
        }
        return Promise.all(replays).then(results => results.some(Boolean));
    }
};
