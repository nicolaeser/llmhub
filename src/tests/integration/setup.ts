import "./support/async-storage";
import { assertDisposableDatabaseUrl, isolateOptionalServices, TEST_APP_SECRET } from "../support/service-env";

assertDisposableDatabaseUrl(process.env, "integration tests");
isolateOptionalServices(process.env);
process.env.APP_SECRET ??= TEST_APP_SECRET;
