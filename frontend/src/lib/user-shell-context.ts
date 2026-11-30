import { createContext } from "react";

/** Cho phép các component dùng chung (như Topbar) nhận biết mình đang render trong layout User ngang. */
export const UserShellContext = createContext(false);
