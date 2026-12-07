"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, type ProxyConfig } from "@/lib/api";
import { toast } from "sonner";
import {
  Loader2,
  Network,
  ShieldOff,
  Waypoints,
} from "lucide-react";
import {
  SettingsActions,
  SettingsCard,
  SettingsRow,
  SettingsSegmented,
} from "./settings-shell";

const TOAST_ID = "settings-proxy";

type ProxyType = ProxyConfig["type"];

const PROXY_OPTIONS: ReadonlyArray<{
  value: ProxyType;
  label: string;
  description: string;
  Icon: React.ComponentType<{ className?: string }>;
}> = [
  { value: "none", label: "Direct", description: "No proxy — connect directly to the internet.", Icon: ShieldOff },
  { value: "http", label: "HTTP / HTTPS", description: "Route through an HTTP CONNECT proxy.", Icon: Network },
  { value: "socks5", label: "SOCKS5", description: "Route through a SOCKS5 proxy server.", Icon: Waypoints },
];

export function ProxySettings() {
  const [proxyType, setProxyType] = useState<ProxyType>("none");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    setLoading(true);
    api
      .getProxySettings()
      .then((config) => {
        setProxyType(config.type);
        setHost(config.host);
        setPort(config.port ? String(config.port) : "");
      })
      .finally(() => setLoading(false));
  }, []);

  const buildConfig = (): ProxyConfig => ({
    type: proxyType,
    host: proxyType === "none" ? "" : host.trim(),
    port: proxyType === "none" ? 0 : parseInt(port, 10) || 0,
  });

  const handleTest = async () => {
    setTesting(true);
    try {
      const result = await api.testProxyConnection(buildConfig());
      if (result.success) {
        toast.success(result.message ?? "Connection succeeded", { id: TOAST_ID });
      } else {
        toast.error(result.message ?? "Connection failed", { id: TOAST_ID });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Test failed", { id: TOAST_ID });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.updateProxySettings(buildConfig());
      toast.success("Proxy settings saved", { id: TOAST_ID });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to save proxy settings", { id: TOAST_ID });
    } finally {
      setSaving(false);
    }
  };

  const proxyEnabled = proxyType !== "none";

  if (loading) {
    return (
      <div className="flex items-center justify-center py-6">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const mode = PROXY_OPTIONS.find((o) => o.value === proxyType) ?? PROXY_OPTIONS[0];
  return (
    <SettingsCard>
      <SettingsRow label="Connection mode" hint={mode.description} control="fit">
        <SettingsSegmented
          label="Connection mode"
          value={proxyType}
          options={PROXY_OPTIONS}
          onChange={(v) => {
            setProxyType(v);
          }}
        />
      </SettingsRow>

      {proxyEnabled && (
        <SettingsRow label="Host" htmlFor="proxy-host" hint="Hostname or IP of the proxy server.">
          <Input
            id="proxy-host"
            placeholder="127.0.0.1"
            value={host}
            className="font-mono text-[12.5px]"
            onChange={(e) => {
              setHost(e.target.value);
            }}
          />
        </SettingsRow>
      )}

      {proxyEnabled && (
        <SettingsRow label="Port" htmlFor="proxy-port">
          <Input
            id="proxy-port"
            type="number"
            placeholder="1080"
            value={port}
            className="font-mono text-[12.5px] @min-[720px]/settings:max-w-[140px]"
            onChange={(e) => {
              setPort(e.target.value);
            }}
            min={1}
            max={65535}
          />
        </SettingsRow>
      )}

      <SettingsActions>
        {proxyEnabled && (
          <Button
            variant="outline"
            size="sm"
            onClick={handleTest}
            disabled={testing || !host.trim() || !port}
          >
            {testing && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Test connection
          </Button>
        )}
        <Button size="sm" onClick={handleSave} disabled={saving}>
          {saving && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
          Save
        </Button>
      </SettingsActions>
    </SettingsCard>
  );
}
