import { loadEnv } from '../config/env.js';
import { COURSE_IMAGE_KEY, courseImageFiles } from '../modules/courses/course-images.js';
import { r2Store } from '../shared/r2.js';
import { createDb, dbConfigFromEnv } from './client.js';

/** One-off: `npm run images:to-r2` moves course logos/banners and lesson files still in the database into the R2 courses bucket. */
const env = loadEnv();
const { db, pool } = createDb(dbConfigFromEnv(env));
const blobs = r2Store(env.R2_COURSES_S3_URL.endpoint, env.R2_COURSES_S3_URL.bucket, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY, 30_000, COURSE_IMAGE_KEY);
try {
  console.log(`Moved ${await courseImageFiles(db, blobs).moveToStore()} course images and lesson files to R2 bucket "${env.R2_COURSES_S3_URL.bucket}".`);
} finally {
  await pool.end();
}
