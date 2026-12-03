import type { Api } from '../../http/api';
import { batchesApi } from './batches.routes';
import { correctionsApi } from './corrections.routes';
import { dashboardApi } from './dashboard.routes';
import { filesApi } from './files.routes';
import { followUpsApi } from './follow-ups.routes';
import { returnsApi } from './returns.routes';
import { settingsApi } from './settings.routes';
import { studentsApi } from './students.routes';
import { usersApi } from './users.routes';
import { verificationApi } from './verification.routes';

/* The tracking panel (/manage): its sign-in and users, the students, their verification, batches and the settings. */
export const panelApis: Api[] = [
  usersApi,
  studentsApi,
  dashboardApi,
  verificationApi,
  returnsApi,
  correctionsApi,
  filesApi,
  followUpsApi,
  batchesApi,
  settingsApi,
];
