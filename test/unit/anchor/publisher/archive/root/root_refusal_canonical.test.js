'use strict';

const { expect } = require('chai');
const fixture = require('../../../../../fixtures/anchor_row_refusal.json');
const { archiveRowRefusalCanonical } = require('../../../../../../src/anchor/publisher/archive/quarantine.js');

describe('root row refusal canonical frozen vectors', function () {
    for (const vector of fixture.vectors) {
        it('matches the frozen string: ' + vector.name, function () {
            expect(archiveRowRefusalCanonical(vector.batch_seq, vector.refused, vector.row_root || undefined))
                .to.equal(vector.canonical);
        });
    }

    it('keeps the signed string disjoint between the root and legacy forms', function () {
        const [rootVector, , legacyVector] = fixture.vectors;
        expect(rootVector.canonical.startsWith('XANCROOTREF|')).to.equal(true);
        expect(legacyVector.canonical.startsWith('XANCROWREF|')).to.equal(true);
        expect(rootVector.canonical).to.not.equal(legacyVector.canonical);
    });

    it('binds the row root: another root over the same rows signs a different string', function () {
        const vector = fixture.vectors[0];
        const other = vector.row_root.replace(/^2/, '3');
        expect(other).to.not.equal(vector.row_root);
        expect(archiveRowRefusalCanonical(vector.batch_seq, vector.refused, other)).to.not.equal(vector.canonical);
    });
});
