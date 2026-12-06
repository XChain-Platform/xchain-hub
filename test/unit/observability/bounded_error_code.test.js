'use strict';

// Copyright © 2025–2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const { boundedErrorCode } = require('../../../src/observability/bounded_error_code.js');

describe('boundedErrorCode', function () {
    it('keeps driver codes and rejects free-form values', function () {
        expect(boundedErrorCode({ code: 'ECONNREFUSED' })).to.equal('ECONNREFUSED');
        expect(boundedErrorCode({ code: 'lowercase' })).to.equal('UNKNOWN');
        expect(boundedErrorCode({ code: 'A'.repeat(49) })).to.equal('UNKNOWN');
        expect(boundedErrorCode(new Error('secret host'))).to.equal('UNKNOWN');
    });
});
