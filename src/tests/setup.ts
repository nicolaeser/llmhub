import { isolateServices, TEST_APP_SECRET } from "./support/service-env";

const BUN_TEST_NODE_ENV = "test";

isolateServices(process.env);
if (!process.env.NODE_ENV || process.env.NODE_ENV === BUN_TEST_NODE_ENV) Reflect.set(process.env, "NODE_ENV", "development");
process.env.APP_SECRET ??= TEST_APP_SECRET;
