import { describe, it, expect } from 'vitest';
import { documentUploadPlan, isPdf, keepsPdfOriginal } from '../flows/pdf';

describe('isPdf', () => {
  it('detects by MIME type', () => {
    expect(isPdf({ type: 'application/pdf', name: 'whatever' })).toBe(true);
  });

  it('detects by .pdf extension, case-insensitive', () => {
    expect(isPdf({ type: '', name: 'passport.PDF' })).toBe(true);
    expect(isPdf({ type: 'application/octet-stream', name: 'doc.pdf' })).toBe(true);
  });

  it('is false for images', () => {
    expect(isPdf({ type: 'image/jpeg', name: 'photo.jpg' })).toBe(false);
    expect(isPdf({ type: 'image/png', name: 'scan.png' })).toBe(false);
  });

  it('handles missing fields defensively', () => {
    expect(isPdf({})).toBe(false);
    expect(isPdf({ name: 'no-extension' })).toBe(false);
  });
});

describe('documentUploadPlan', () => {
  it('keeps a proof of address PDF as the original file (file history check, PA-19)', () => {
    expect(documentUploadPlan({ type: 'application/pdf', name: 'bill.pdf' }, 'proof_of_address')).toBe('original_pdf');
    expect(keepsPdfOriginal('proof_of_address')).toBe(true);
  });
  it('still renders an identity document PDF to a JPEG', () => {
    expect(documentUploadPlan({ type: 'application/pdf', name: 'passport.pdf' }, 'passport')).toBe('pdf_to_jpeg');
    expect(documentUploadPlan({ type: 'application/pdf' }, undefined)).toBe('pdf_to_jpeg');
  });
  it('sends images as they are', () => {
    expect(documentUploadPlan({ type: 'image/jpeg', name: 'bill.jpg' }, 'proof_of_address')).toBe('image');
  });
});
