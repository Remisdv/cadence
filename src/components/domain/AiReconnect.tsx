/**
 * « Se reconnecter » d'une IA de code : ouvre la connexion guidée de sa CLI (terminal intégré,
 * commande de connexion, nouvelle détection), comme « Se connecter » de l'onboarding. Montré sur
 * une erreur d'authentification du chat et sur une IA non connectée des Réglages.
 */
import { useState, type MouseEvent } from "react";
import type { AiId } from "@/lib/types";
import { Button, type ButtonProps } from "@/components/ui/Button";
import { toolOfAi } from "@/lib/domain/tools";
import { useTools } from "@/lib/query/queries";
import { ToolInstallDialog } from "./ToolInstallDialog";

export interface AiReconnectButtonProps {
  ai: AiId;
  label?: string;
  size?: ButtonProps["size"];
  variant?: ButtonProps["variant"];
}

/** Bouton qui ouvre la connexion de la CLI de `ai` ; rien si la CLI n'a pas de commande de connexion. */
export function AiReconnectButton({
  ai,
  label = "Se reconnecter",
  size = "compact",
  variant = "secondary",
}: AiReconnectButtonProps) {
  const tools = useTools().data;
  const [open, setOpen] = useState(false);
  const tool = tools?.tools.find((t) => t.id === toolOfAi[ai]);
  if (!tools || !tool || tool.status === "missing" || !tool.login) return null;
  // Dans une étiquette (choix de l'IA par défaut) : le clic ne coche pas la case.
  const click = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOpen(true);
  };
  return (
    <>
      <Button size={size} variant={variant} icon="user" onClick={click}>
        {label}
      </Button>
      {open && (
        <ToolInstallDialog
          tool={tool}
          start="login"
          platform={tools.platform}
          open
          onOpenChange={(next) => !next && setOpen(false)}
        />
      )}
    </>
  );
}
