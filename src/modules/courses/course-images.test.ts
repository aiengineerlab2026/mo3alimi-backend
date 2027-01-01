import { describe, expect, it } from 'vitest';
import type { Db } from '../../db/client.js';
import { memoryBlobs } from '../../shared/r2.js';
import { COURSE_IMAGE_KEY, courseImageFiles } from './course-images.js';

const course = '00000000-0000-0000-0000-000000000001';
const logo = `${course}/logo/${'a'.repeat(64)}.jpeg`;
const noDb = undefined as unknown as Db; // url() never touches the database
const doc = `${course}/documents/00000000-0000-0000-0000-000000000002.png`;

describe('courseImageFiles.url', () => {
  it('serves logos and banners from the public bucket address, lesson files only through signed links', async () => {
    const blobs = memoryBlobs(COURSE_IMAGE_KEY);
    await blobs.put(logo, Buffer.from('x'), 'image/jpeg');
    await blobs.put(doc, Buffer.from('x'), 'image/png');
    const files = courseImageFiles(noDb, blobs, 'https://pub-x.r2.dev');
    expect(files.url(logo)).toBe(`https://pub-x.r2.dev/${logo}`);
    expect(files.url(doc)).toBe(`https://blobs.test/${doc}`); // never the public address
    expect(files.url(`${course}/logo/../../secret.jpeg`)).toBeNull();
    expect(files.url(null)).toBeNull();
    expect(courseImageFiles(noDb, blobs).url(logo)).toBe(`https://blobs.test/${logo}`); // no public address: signed
  });
});
