import { describe, expect, it } from 'vitest';
import { proposedSeatText, seatStatusText } from '../specialist-planka-seat';

const ASK = 'Ana: let marketing move its own cards';

describe('specialist Planka seat text', () => {
  it("a new seat names every board and the user's words", () => {
    expect(
      proposedSeatText(null, {
        plankaSeat: { boards: ['102', '101'] },
        plankaSeatRequestedBy: ASK,
      }),
    ).toBe(`Planka seat identity: board editor on 101, 102 (new identity) — asked: "${ASK}"`);
  });

  it('widening an active seat shows what it adds, from row.proposal', () => {
    expect(
      proposedSeatText(
        { boards: ['101'] },
        { plankaSeat: { boards: ['101', '103'] }, plankaSeatRequestedBy: ASK },
      ),
    ).toBe(`Planka seat identity: board editor on 101, 103 (adds 103) — asked: "${ASK}"`);
  });

  it('narrowing and swapping show what they remove', () => {
    expect(proposedSeatText({ boards: ['101', '102'] }, { plankaSeat: { boards: ['101'] } })).toBe(
      'Planka seat identity: board editor on 101 (removes 102)',
    );
    expect(proposedSeatText({ boards: ['101'] }, { plankaSeat: { boards: ['102'] } })).toBe(
      'Planka seat identity: board editor on 102 (adds 102; removes 101)',
    );
  });

  it('removal names the boards that lose the seat; unchanged or absent is nothing', () => {
    expect(proposedSeatText({ boards: ['101', '102'] }, { plankaSeat: null })).toBe(
      'remove Planka seat identity (boards 101, 102)',
    );
    expect(proposedSeatText({ boards: ['101'] }, { plankaSeat: { boards: ['101'] } })).toBeNull();
    expect(proposedSeatText(null, { plankaSeat: null })).toBeNull();
    expect(proposedSeatText({ boards: ['101'] }, {})).toBeNull();
    expect(proposedSeatText(null, null)).toBeNull();
  });

  it('status shows identifiers only, never a secret slot', () => {
    const state = {
      status: 'active',
      boards: ['102', '101'],
      secretSlot: 'int--planka--acme--SEAT_MARKETING_API_KEY',
      plankaUserId: '9',
    } as never;
    const text = seatStatusText(state);
    expect(text).toBe('active (boards 101, 102)');
    expect(text).not.toMatch(/SEAT_|int--|API_KEY/);
    expect(seatStatusText({ status: 'revoked', pendingCleanup: ['102'] })).toBe(
      'revoked, leaving 1 board(s)',
    );
    expect(seatStatusText(null)).toBe('—');
  });
});
