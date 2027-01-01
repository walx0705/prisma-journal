import { module } from "@prisma/composer";
import webService from "./src/service.ts";

// 项目名必须与 Prisma Console 里先建好的空项目名一致：prisma-jp
// 本项目不需要数据库，只 provision 一个 web 服务。
export default module("prisma-jp", ({ provision }) => {
  provision(webService);
});
