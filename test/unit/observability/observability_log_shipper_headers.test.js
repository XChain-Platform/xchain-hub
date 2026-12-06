'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// Pin that inline scrubbing redacts credentials inside an inspected headers object.
// (An HTTP client error prints its request headers with quoted hyphenated keys.)
const { expect } = require('chai');
const { scrubMessage } = require('../../../src/observability/logShipper.js');

describe('observability log shipper: inspected header objects', function () {
  it('redacts quoted hyphenated keys from inspected HTTP errors', function () {
    const message = "headers: { 'x-api-key': 'axios-secret' }";
    expect(scrubMessage(message)).to.equal("headers: { 'x-api-key': [redacted] }");
  });
});
