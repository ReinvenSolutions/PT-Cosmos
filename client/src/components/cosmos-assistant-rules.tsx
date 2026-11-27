import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Loader2, Plus, RotateCcw, Trash2 } from "lucide-react";
import {
  COSMOS_RULE_BODY_MAX,
  COSMOS_RULE_TITLE_MAX,
  type CosmosAssistantRule,
} from "@shared/cosmosAssistantRules";
import type { CosmosRevisionSummary } from "@shared/cosmosKnowledgeArchive";

type Draft = { title: string; body: string; enabled: boolean };

function toDraft(rule: CosmosAssistantRule): Draft {
  return { title: rule.title, body: rule.body, enabled: rule.enabled };
}

export function CosmosAssistantRulesPanel() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});

  const { data: rules = [], isLoading } = useQuery<CosmosAssistantRule[]>({
    queryKey: ["/api/admin/cosmos-rules"],
  });

  const { data: deleted = [] } = useQuery<CosmosRevisionSummary[]>({
    queryKey: ["/api/admin/cosmos-rules-trash"],
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/cosmos-rules"] });
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/cosmos-rules-trash"] });
  };

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/admin/cosmos-rules", {
        title: "Nueva regla",
        body: "Escribe aquí lo que Cosmos debe hacer o evitar.",
        enabled: true,
      });
      return res.json() as Promise<CosmosAssistantRule>;
    },
    onSuccess: (created) => {
      queryClient.setQueryData<CosmosAssistantRule[]>(["/api/admin/cosmos-rules"], (prev) => [
        ...(prev ?? []),
        created,
      ]);
      setDrafts((prev) => ({ ...prev, [created.id]: toDraft(created) }));
      toast({ title: "Regla agregada", description: "Las demás reglas no cambiaron." });
    },
    onError: (e: Error) => {
      toast({ title: "No se pudo crear la regla", description: e.message, variant: "destructive" });
    },
  });

  const saveMutation = useMutation({
    mutationFn: async (rule: CosmosAssistantRule) => {
      const draft = drafts[rule.id] ?? toDraft(rule);
      const res = await apiRequest("PUT", `/api/admin/cosmos-rules/${rule.id}`, draft);
      return res.json() as Promise<CosmosAssistantRule>;
    },
    onSuccess: (saved) => {
      queryClient.setQueryData<CosmosAssistantRule[]>(["/api/admin/cosmos-rules"], (prev) =>
        (prev ?? []).map((rule) => (rule.id === saved.id ? saved : rule))
      );
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[saved.id];
        return next;
      });
      toast({ title: "Regla guardada", description: "La versión anterior quedó disponible para restaurar." });
    },
    onError: (e: Error) => {
      toast({ title: "No se pudo guardar", description: e.message, variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiRequest("DELETE", `/api/admin/cosmos-rules/${id}`);
      return id;
    },
    onSuccess: (id) => {
      queryClient.setQueryData<CosmosAssistantRule[]>(["/api/admin/cosmos-rules"], (prev) =>
        (prev ?? []).filter((rule) => rule.id !== id)
      );
      invalidate();
      toast({ title: "Regla quitada", description: "Las otras siguen igual. Puedes restaurarla abajo." });
    },
    onError: (e: Error) => {
      toast({ title: "No se pudo quitar", description: e.message, variant: "destructive" });
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await apiRequest("POST", `/api/admin/cosmos-revisions/${id}/restore`);
      return res.json() as Promise<{ scope: "rule"; rule: CosmosAssistantRule }>;
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "Regla restaurada" });
    },
    onError: (e: Error) => {
      toast({ title: "No se pudo restaurar", description: e.message, variant: "destructive" });
    },
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
        Cargando reglas…
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">
          Cada regla se guarda sola. Agregar, apagar o quitar una no reescribe las demás ni el idioma, las herramientas ni los contextos.
        </p>
        <Button type="button" size="sm" onClick={() => createMutation.mutate()} disabled={createMutation.isPending}>
          {createMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
          Nueva regla
        </Button>
      </div>

      {rules.map((rule) => {
        const draft = drafts[rule.id] ?? toDraft(rule);
        const dirty =
          draft.title !== rule.title || draft.body !== rule.body || draft.enabled !== rule.enabled;
        return (
          <Card key={rule.id} className={draft.enabled ? undefined : "opacity-70"}>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-2">
                  <Label htmlFor={`rule-title-${rule.id}`}>Título</Label>
                  <Input
                    id={`rule-title-${rule.id}`}
                    value={draft.title}
                    maxLength={COSMOS_RULE_TITLE_MAX}
                    onChange={(event) =>
                      setDrafts((prev) => ({ ...prev, [rule.id]: { ...draft, title: event.target.value } }))
                    }
                  />
                </div>
                <div className="flex items-center gap-2 pt-6">
                  <Label htmlFor={`rule-on-${rule.id}`} className="text-xs text-muted-foreground">
                    {draft.enabled ? "Activa" : "Apagada"}
                  </Label>
                  <Switch
                    id={`rule-on-${rule.id}`}
                    checked={draft.enabled}
                    onCheckedChange={(checked) =>
                      setDrafts((prev) => ({ ...prev, [rule.id]: { ...draft, enabled: checked } }))
                    }
                  />
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              <Textarea
                value={draft.body}
                maxLength={COSMOS_RULE_BODY_MAX}
                rows={4}
                className="min-h-[96px] resize-y text-sm leading-relaxed"
                onChange={(event) =>
                  setDrafts((prev) => ({ ...prev, [rule.id]: { ...draft, body: event.target.value } }))
                }
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={deleteMutation.isPending}
                  onClick={() => {
                    if (!window.confirm(`¿Quitar «${rule.title}»? Las demás reglas no cambian y esta queda para restaurar.`)) {
                      return;
                    }
                    deleteMutation.mutate(rule.id);
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                  Quitar
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!dirty || saveMutation.isPending || !draft.title.trim() || !draft.body.trim()}
                  onClick={() => saveMutation.mutate(rule)}
                >
                  Guardar esta regla
                </Button>
              </div>
            </CardContent>
          </Card>
        );
      })}

      {deleted.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Reglas quitadas</CardTitle>
            <CardDescription>Restaurar una no modifica las que siguen activas.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2">
              {deleted.map((item) => (
                <li key={item.id} className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{item.label}</p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(item.createdAt).toLocaleString("es-CO", { dateStyle: "medium", timeStyle: "short" })}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={restoreMutation.isPending}
                    onClick={() => restoreMutation.mutate(item.id)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Restaurar
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
