'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const Validators = require('../../../../src/hub/validators.js');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const launchSet = require('../../../../src/consensus/launch_validator_set.js');

const LISTED = gateRegistry.get(launchSet.PUBKEYS)[0];
const OUTSIDER = '02'.repeat(32);

function rows() {
    return [
        { signing_pubkey: LISTED, addr: 'listed.example', chains: null },
        { signing_pubkey: OUTSIDER, addr: 'outsider.example', chains: null },
    ];
}

function fixture(network, height) {
    const validators = new Validators();
    validators.network = network;
    Object.defineProperty(validators, '_latestBlockIndex', { value: height, writable: true });
    validators.db = {
        findActiveValidators: sinon.stub().resolves(rows()),
        findActiveValidatorChains: sinon.stub().resolves(rows()),
        findActiveValidatorRoster: sinon.stub().resolves(rows()),
        findValidatorsBySigningPubkey: sinon.stub().resolves(rows()),
        updateValidatorByAddr: sinon.stub().resolves(),
        setValidator: sinon.stub().resolves(),
    };
    validators.peerManager = { setValidatorPubkeys: sinon.stub() };
    return validators;
}

describe('validator registry launch set', function () {
    afterEach(function () { sinon.restore(); });

    it('removes outsiders from local quorum, peer admission and chain-pair sets on mainnet', async function () {
        const validators = fixture('mainnet', 980200);
        expect(await validators.loadValidatorSet()).to.deep.equal([
            { pubkey: LISTED, addr: 'listed.example' },
        ]);
        await validators.loadValidatorPubkeys();
        expect([...validators.peerManager.setValidatorPubkeys.firstCall.args[0].values()]).to.deep.equal([LISTED]);
        const pairs = await validators.loadChainPairValidators();
        for (const members of pairs.values()) expect(members.map(member => member.pubkey)).to.deep.equal([LISTED]);
    });

    it('refuses outsider registration while the mainnet launch set is active', async function () {
        const validators = fixture('mainnet', 980200);
        let error;
        try { await validators.registerValidator(OUTSIDER, 'outsider.example'); }
        catch (caught) { error = caught; }
        expect(error).to.be.an('error').with.property(
            'message', 'Signing pubkey is not in the active mainnet launch validator set');
        expect(validators.db.setValidator.called).to.equal(false);
    });

    it('fails closed before the mainnet height arrives after restart', async function () {
        const validators = fixture('mainnet', null);
        expect(await validators.loadValidatorSet()).to.deep.equal([
            { pubkey: LISTED, addr: 'listed.example' },
        ]);

        let error;
        try { await validators.registerValidator(OUTSIDER, 'outsider.example'); }
        catch (caught) { error = caught; }
        expect(error).to.be.an('error').with.property(
            'message', 'Signing pubkey is not in the active mainnet launch validator set');
        expect(validators.db.setValidator.called).to.equal(false);
    });

    it('leaves testnet open and lifts mainnet registry filtering at the lift height', async function () {
        expect(await fixture('testnet', 980200).loadValidatorSet()).to.have.length(2);
        const lift = gateRegistry.get(launchSet.LIFT).mainnet;
        expect(await fixture('mainnet', lift).loadValidatorSet()).to.have.length(2);
    });
});
