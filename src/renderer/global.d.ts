import { AppApi } from "../shared/types";

declare global {
  interface Window {
    obmenApi: AppApi;
  }
}
