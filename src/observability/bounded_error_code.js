/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/

'use strict';

function boundedErrorCode(error) {
    const code = error && typeof error.code === 'string' ? error.code : '';
    return /^[A-Z][A-Z0-9_]{0,47}$/.test(code) ? code : 'UNKNOWN';
}

module.exports = { boundedErrorCode };
