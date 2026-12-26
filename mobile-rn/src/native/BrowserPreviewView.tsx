import { requireNativeComponent, type ViewProps } from "react-native";

export interface BrowserPreviewViewProps extends ViewProps {
  readonly url?: string;
  readonly reloadNonce?: number;
}

export const BrowserPreviewView = requireNativeComponent<BrowserPreviewViewProps>(
  "LmcpBrowserPreviewView"
);
