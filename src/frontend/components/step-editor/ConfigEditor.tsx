import { Add as AddIcon, CallSplit as CallSplitIcon, Delete as DeleteIcon } from "@mui/icons-material";
import {
	Alert,
	Autocomplete,
	Box,
	Button,
	FormControl,
	FormControlLabel,
	IconButton,
	InputLabel,
	MenuItem,
	Select,
	Stack,
	Switch,
	TextField,
	Typography
} from "@mui/material";
import React from "react";
import { WppMessageFlowStepType } from "../../types/flow.types";
import { designSystem } from "../../styles/design-system";
import { changeQueryMode, CUSTOMER_RESOLUTION_OPERATION, isResolutionStoreAs } from "./step-config";

interface ConfigEditorProps {
	stepType: WppMessageFlowStepType;
	config: Record<string, any>;
	onChange: (config: Record<string, any>) => void;
}

export const ConfigEditor: React.FC<ConfigEditorProps> = ({ stepType, config, onChange }) => {
	const operationLabelId = React.useId();
	const updateField = (field: string, value: any) => {
		onChange({ ...config, [field]: value });
	};

	// QUERY - Executar SQL
	if (stepType === "QUERY") {
		const modeSelector = (
			<FormControl fullWidth>
				<InputLabel id={operationLabelId}>Operação da consulta</InputLabel>
				<Select labelId={operationLabelId} label="Operação da consulta" value={config.operation || "sql"}
					onChange={(event) => onChange(changeQueryMode(config, event.target.value))}>
					<MenuItem value="sql">Consultar SQL</MenuItem>
					<MenuItem value={CUSTOMER_RESOLUTION_OPERATION}>Identificar e vincular cliente pelo telefone</MenuItem>
				</Select>
			</FormControl>
		);
		if (config.operation === CUSTOMER_RESOLUTION_OPERATION) {
			return (
				<Stack spacing={2}>
					{modeSelector}
					<TextField label="Variável do resultado" value={config.storeAs || ""} fullWidth required
						onChange={(event) => updateField("storeAs", event.target.value)}
						error={!isResolutionStoreAs(config.storeAs)}
						helperText="Use letras, números e sublinhado. Exemplo: customerResolution. Não use contact ou message." />
					<Alert severity="info">
						Procura o telefone no CRM e preenche somente um vínculo vazio quando encontra um único cliente.
						O responsável continua sendo definido pelas próximas etapas do fluxo.
					</Alert>
					<Typography variant="body2">
						Na etapa de roteamento, use <code>{config.storeAs || "customerResolution"}.status</code> e as rotas
						{" "}<code>found</code>, <code>not_found</code>, <code>ambiguous</code> e <code>unavailable</code>.
					</Typography>
				</Stack>
			);
		}
		const params = config.params || [];

		const addParam = () => {
			updateField("params", [...params, ""]);
		};

		const updateParam = (index: number, value: string) => {
			const newParams = [...params];
			newParams[index] = value;
			updateField("params", newParams);
		};

		const removeParam = (index: number) => {
			const newParams = params.filter((_: any, i: number) => i !== index);
			updateField("params", newParams);
		};

		return (
			<>
				<Stack spacing={2}>
					{modeSelector}
					<TextField
						label="Query SQL"
						value={config.query || ""}
						onChange={(e) => updateField("query", e.target.value)}
						multiline
						rows={4}
						fullWidth
						required
						placeholder="SELECT * FROM users WHERE id = ?"
						helperText="Use ? para parâmetros. Exemplo: SELECT * FROM users WHERE id = ?"
						sx={{
							"& .MuiOutlinedInput-root": {
								transition: designSystem.animations.smooth,
								"&:hover fieldset": {
									borderColor: "primary.main",
								},
								"&.Mui-focused fieldset": {
									borderColor: "primary.main",
									borderWidth: 2,
									boxShadow: "0 0 0 3px rgba(102, 126, 234, 0.1)",
								},
							},
						}}
					/>

					<TextField
						label="Armazenar Como (storeAs)"
						value={config.storeAs || ""}
						onChange={(e) => updateField("storeAs", e.target.value)}
						fullWidth
						placeholder="Ex: user, customer, availableUsers"
						helperText="Nome da variável no contexto onde o resultado será armazenado"
						sx={{
							"& .MuiOutlinedInput-root": {
								transition: designSystem.animations.smooth,
								"&:hover fieldset": {
									borderColor: "primary.main",
								},
								"&.Mui-focused fieldset": {
									borderColor: "primary.main",
									borderWidth: 2,
									boxShadow: "0 0 0 3px rgba(102, 126, 234, 0.1)",
								},
							},
						}}
					/>

					<Box
						sx={{
							background: designSystem.gradients.slate,
							p: 2,
							borderRadius: designSystem.spacing.lg,
							border: "1px solid rgba(102, 126, 234, 0.2)",
							boxShadow: designSystem.shadows.sm,
						}}
					>
						<Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 2 }}>
							<AddIcon fontSize="small" sx={{ color: "primary.main" }} />
							<Typography 
								variant="subtitle2" 
								sx={{ 
									fontWeight: 700, 
									background: designSystem.gradients.primary,
									backgroundClip: "text",
									WebkitBackgroundClip: "text",
									WebkitTextFillColor: "transparent",
								}}
							>
								Parâmetros
							</Typography>
						</Box>
						{params.map((param: string, index: number) => (
							<Box key={index} sx={{ display: "flex", gap: 1, mb: 1 }}>
								<TextField
									value={param}
									onChange={(e) => updateParam(index, e.target.value)}
									fullWidth
									size="small"
									placeholder="${contact.userId} ou valor direto"
									helperText={index === 0 ? "Use ${variavel} para interpolação" : ""}
									sx={{
										"& .MuiOutlinedInput-root": {
											transition: designSystem.animations.smooth,
											"&:hover fieldset": {
												borderColor: "primary.main",
											},
											"&.Mui-focused fieldset": {
												borderColor: "primary.main",
												borderWidth: 2,
												boxShadow: "0 0 0 3px rgba(102, 126, 234, 0.1)",
											},
										},
									}}
								/>
								<IconButton 
									onClick={() => removeParam(index)} 
									color="error" 
									size="small"
									sx={{
										transition: designSystem.animations.hover,
										"&:hover": {
											backgroundColor: "rgba(220, 38, 38, 0.1)",
										},
									}}
								>
									<DeleteIcon />
								</IconButton>
							</Box>
						))}
						<Button 
							startIcon={<AddIcon />} 
							onClick={addParam} 
							variant="outlined" 
							size="small"
							sx={{
								borderColor: "primary.main",
								color: "primary.main",
								transition: designSystem.animations.smooth,
								"&:hover": {
									background: designSystem.gradients.slate,
									borderColor: "primary.main",
								},
							}}
						>
							Adicionar Parâmetro
						</Button>
					</Box>

					<Box sx={{ display: "flex", gap: 2 }}>
						<FormControlLabel
							control={
								<Switch
									checked={config.single || false}
									onChange={(e) => updateField("single", e.target.checked)}
									sx={{
										"& .MuiSwitch-switchBase.Mui-checked": {
											color: "primary.main",
										},
										"& .MuiSwitch-switchBase.Mui-checked + .MuiSwitch-track": {
											backgroundColor: "primary.main",
										},
									}}
								/>
							}
							label="Retornar um único registro"
						/>
						<FormControlLabel
							control={
								<Switch
									checked={config.required || false}
									onChange={(e) => updateField("required", e.target.checked)}
									sx={{
										"& .MuiSwitch-switchBase.Mui-checked": {
											color: "primary.main",
										},
										"& .MuiSwitch-switchBase.Mui-checked + .MuiSwitch-track": {
											backgroundColor: "primary.main",
										},
									}}
								/>
							}
							label="Obrigatório (erro se vazio)"
						/>
					</Box>
				</Stack>
			</>
		);
	}

	// CONDITION - Avaliar condição
	if (stepType === "CONDITION") {
		const operators = [
			{ value: "equals", label: "Igual (=)" },
			{ value: "notEquals", label: "Diferente (≠)" },
			{ value: "contains", label: "Contém" },
			{ value: "in", label: "Está em (IN)" },
			{ value: "gt", label: "Maior que (>)" },
			{ value: "gte", label: "Maior ou igual (≥)" },
			{ value: "lt", label: "Menor que (<)" },
			{ value: "lte", label: "Menor ou igual (≤)" },
			{ value: "exists", label: "Existe (não null)" },
			{ value: "regex", label: "RegEx" }
		];

		return (
			<>
				<Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 2 }}>
					<CallSplitIcon fontSize="small" sx={{ color: "warning.main" }} />
					<Typography 
						variant="subtitle2" 
						sx={{ 
							fontWeight: 700,
							background: designSystem.gradients.warning,
							backgroundClip: "text",
							WebkitBackgroundClip: "text",
							WebkitTextFillColor: "transparent",
						}}
					>
						Configuração de Condição
					</Typography>
				</Box>
				<Stack spacing={2}>
					<TextField
						label="Campo a Avaliar"
						value={config.field || ""}
						onChange={(e) => updateField("field", e.target.value)}
						fullWidth
						required
						placeholder="contact.isOnlyAdmin, user.role, message.body"
						helperText="Campo do contexto a ser avaliado (ex: contact.isOnlyAdmin)"
						sx={{
							"& .MuiOutlinedInput-root": {
								transition: designSystem.animations.smooth,
								"&:hover fieldset": {
									borderColor: "warning.main",
								},
								"&.Mui-focused fieldset": {
									borderColor: "warning.main",
									borderWidth: 2,
									boxShadow: "0 0 0 3px rgba(251, 191, 36, 0.1)",
								},
							},
						}}
					/>

					<FormControl fullWidth required>
						<InputLabel>Operador</InputLabel>
						<Select
							value={config.operator || "equals"}
							label="Operador"
							onChange={(e) => updateField("operator", e.target.value)}
							sx={{
								transition: designSystem.animations.smooth,
								"& .MuiOutlinedInput-root": {
									"&:hover fieldset": {
										borderColor: "warning.main",
									},
									"&.Mui-focused fieldset": {
										borderColor: "warning.main",
										borderWidth: 2,
									},
								},
							}}
						>
							{operators.map((op) => (
								<MenuItem key={op.value} value={op.value}>
									{op.label}
								</MenuItem>
							))}
						</Select>
					</FormControl>

					{config.operator !== "exists" && (
						<TextField
							label="Valor de Comparação"
							value={config.value ?? ""}
							onChange={(e) => {
								// Tenta converter para boolean/number se apropriado
								let value: any = e.target.value;
								if (value === "true") value = true;
								else if (value === "false") value = false;
								else if (!isNaN(Number(value)) && value !== "") value = Number(value);
								updateField("value", value);
							}}
							fullWidth
							placeholder="true, false, admin, 123, etc."
							helperText="Valor para comparar. Digite true/false para boolean, números serão convertidos automaticamente"
							sx={{
								"& .MuiOutlinedInput-root": {
									transition: designSystem.animations.smooth,
									"&:hover fieldset": {
										borderColor: "warning.main",
									},
									"&.Mui-focused fieldset": {
										borderColor: "warning.main",
										borderWidth: 2,
										boxShadow: "0 0 0 3px rgba(251, 191, 36, 0.1)",
									},
								},
							}}
						/>
					)}
				</Stack>

				{/* Alertas informativos por operador */}
				{config.operator === "equals" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo é exatamente igual ao valor de comparação.
					</Alert>
				)}

				{config.operator === "notEquals" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo é diferente do valor de comparação.
					</Alert>
				)}

				{config.operator === "contains" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo (texto) contém o valor de comparação como substring.
					</Alert>
				)}

				{config.operator === "in" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo está dentro de uma lista de valores. Separe os valores com vírgula.
					</Alert>
				)}

				{config.operator === "gt" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo é maior que o valor de comparação. Use números.
					</Alert>
				)}

				{config.operator === "gte" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo é maior ou igual ao valor de comparação. Use números.
					</Alert>
				)}

				{config.operator === "lt" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo é menor que o valor de comparação. Use números.
					</Alert>
				)}

				{config.operator === "lte" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo é menor ou igual ao valor de comparação. Use números.
					</Alert>
				)}

				{config.operator === "exists" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo existe e não é null/undefined. Não precisa de valor de comparação.
					</Alert>
				)}

				{config.operator === "regex" && (
					<Alert 
						severity="info" 
						sx={{ 
							mt: 2,
							background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
							border: "1px solid rgba(59, 130, 246, 0.2)",
							borderRadius: 1.5,
						}}
					>
						Verifica se o campo corresponde a um padrão RegEx. Exemplo: <code>^[A-Z].*@gmail\\.com$</code>
					</Alert>
				)}
			</>
		);
	}

	// ROUTER - Roteamento por valor
	if (stepType === "ROUTER") {
		return (
			<>
				<TextField
					label="Campo a Avaliar"
					value={config.field || ""}
					onChange={(e) => updateField("field", e.target.value)}
					fullWidth
					required
					placeholder="message.body, user.department, contact.type"
					helperText="Campo cujo valor será usado para rotear (ex: message.body)"
					sx={{
						"& .MuiOutlinedInput-root": {
							transition: designSystem.animations.smooth,
							"&:hover fieldset": {
								borderColor: "primary.main",
							},
							"&.Mui-focused fieldset": {
								borderColor: "primary.main",
								borderWidth: 2,
								boxShadow: "0 0 0 3px rgba(102, 126, 234, 0.1)",
							},
						},
					}}
				/>

				<Alert 
					severity="info" 
					sx={{ 
						mt: 2,
						background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
						border: "1px solid rgba(59, 130, 246, 0.2)",
						borderRadius: 1.5,
					}}
				>
					As rotas são configuradas na seção "Conexões Condicionais" acima.
					<br />O valor do campo será comparado com as chaves das rotas.
				</Alert>
			</>
		);
	}

	// ASSIGN - Atribuir chat
	if (stepType === "ASSIGN") {
		return (
			<>
				<Stack spacing={2}>
					<TextField
						label="ID do Usuário"
						value={config.userId ?? ""}
						onChange={(e) => {
							let value: any = e.target.value;
							if (value === "-1") value = -1;
							else if (!isNaN(Number(value)) && value !== "") value = Number(value);
							updateField("userId", value);
						}}
						fullWidth
						placeholder="-1 para admin, ou ID específico"
						helperText="Use -1 para atribuir ao admin, ou ${user.id} para interpolação"
						sx={{
							"& .MuiOutlinedInput-root": {
								transition: designSystem.animations.smooth,
								"&:hover fieldset": {
									borderColor: "success.main",
								},
								"&.Mui-focused fieldset": {
									borderColor: "success.main",
									borderWidth: 2,
									boxShadow: "0 0 0 3px rgba(52, 211, 153, 0.1)",
								},
							},
						}}
					/>

					<FormControlLabel label="Validar usuário ativo e setor antes de atribuir"
						control={<Switch checked={config.validateUser === true} onChange={(event) => onChange({ ...config,
							validateUser: event.target.checked,
							...(event.target.checked && config.fallbackRequireAdmin === undefined ? { fallbackRequireAdmin: true } : {}) })} />} />
					{config.validateUser === true && (
						<Stack spacing={2}>
							<TextField label="ID do usuário de contingência" type="number" fullWidth required value={config.fallbackUserId ?? ""}
								onChange={(event) => updateField("fallbackUserId", event.target.value === "" ? null : Number(event.target.value))}
								helperText="Recebe o atendimento se o usuário principal estiver inativo, ausente ou em outro setor." />
							<FormControlLabel label="Exigir administrador na contingência"
								control={<Switch checked={config.fallbackRequireAdmin === true} onChange={(event) => updateField("fallbackRequireAdmin", event.target.checked)} />} />
							<Alert severity="info">A indisponibilidade temporária do CRM mantém o destino principal aprovado. Estar offline não impede a atribuição.</Alert>
						</Stack>
					)}

					<TextField
						label="ID da Carteira"
						value={config.walletId ?? ""}
						onChange={(e) => {
							const value = e.target.value === "" ? null : Number(e.target.value);
							updateField("walletId", value);
						}}
						fullWidth
						placeholder="Deixe vazio para null"
						sx={{
							"& .MuiOutlinedInput-root": {
								transition: designSystem.animations.smooth,
								"&:hover fieldset": {
									borderColor: "success.main",
								},
								"&.Mui-focused fieldset": {
									borderColor: "success.main",
									borderWidth: 2,
									boxShadow: "0 0 0 3px rgba(52, 211, 153, 0.1)",
								},
							},
						}}
					/>

					<FormControl fullWidth>
						<InputLabel>Prioridade</InputLabel>
						<Select
							value={config.priority || "NORMAL"}
							label="Prioridade"
							onChange={(e) => updateField("priority", e.target.value)}
							sx={{
								transition: designSystem.animations.smooth,
								"& .MuiOutlinedInput-root": {
									"&:hover fieldset": {
										borderColor: "success.main",
									},
									"&.Mui-focused fieldset": {
										borderColor: "success.main",
										borderWidth: 2,
									},
								},
							}}
						>
							<MenuItem value="LOW">Baixa</MenuItem>
							<MenuItem value="NORMAL">Normal</MenuItem>
							<MenuItem value="HIGH">Alta</MenuItem>
							<MenuItem value="URGENT">Urgente</MenuItem>
						</Select>
					</FormControl>

					<FormControl fullWidth>
						<InputLabel>Tipo de Chat</InputLabel>
						<Select
							value={config.type || "RECEPTIVE"}
							label="Tipo de Chat"
							onChange={(e) => updateField("type", e.target.value)}
							sx={{
								transition: designSystem.animations.smooth,
								"& .MuiOutlinedInput-root": {
									"&:hover fieldset": {
										borderColor: "success.main",
									},
									"&.Mui-focused fieldset": {
										borderColor: "success.main",
										borderWidth: 2,
									},
								},
							}}
						>
							<MenuItem value="RECEPTIVE">Receptivo</MenuItem>
							<MenuItem value="ACTIVE">Ativo</MenuItem>
							<MenuItem value="INTERNAL">Interno</MenuItem>
						</Select>
					</FormControl>

					<TextField
						label="Mensagem do Sistema"
						value={config.systemMessage || ""}
						onChange={(e) => updateField("systemMessage", e.target.value)}
						fullWidth
						multiline
						rows={2}
						placeholder="Chat atribuído a ${user.name}"
						helperText="Mensagem exibida no sistema. Use ${variavel} para interpolação"
						sx={{
							"& .MuiOutlinedInput-root": {
								transition: designSystem.animations.smooth,
								"&:hover fieldset": {
									borderColor: "success.main",
								},
								"&.Mui-focused fieldset": {
									borderColor: "success.main",
									borderWidth: 2,
									boxShadow: "0 0 0 3px rgba(52, 211, 153, 0.1)",
								},
							},
						}}
					/>
				</Stack>
			</>
		);
	}

	if (stepType === "CHECK_AVAILABLE_USERS") {
		return (
			<Autocomplete<number, true, false, true>
				multiple freeSolo options={[]}
				value={Array.isArray(config.excludedUserIds) ? config.excludedUserIds : []}
				getOptionLabel={(id) => String(id)}
				onChange={(_event, values) => updateField("excludedUserIds", [...new Set(values.map(value =>
					typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value))])}
				renderInput={(params) => <TextField {...params} label="Operadores excluídos" helperText="Digite o código do operador e pressione Enter. A exceção vale somente nesta etapa." />}
			/>
		);
	}

	// Steps específicos que não precisam de configuração
	const noConfigSteps = [
		"SEND_TO_ADMIN",
		"CHECK_ONLY_ADMIN",
		"CHECK_LOALTY",
		"SELLER_MENU",
		"CHOOSE_SELLER",
		"CHECK_NEED_TRANSFER",
		"ADMIN_MENU",
		"CHOOSE_SECTOR",
		"CHOOSE_AGENT",
		"SATISFACTION"
	];

	if (noConfigSteps.includes(stepType)) {
		return (
			<Alert 
				severity="info"
				sx={{ 
					background: "linear-gradient(135deg, rgba(96, 165, 250, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%)",
					border: "1px solid rgba(59, 130, 246, 0.2)",
					borderRadius: 1.5,
				}}
			>
				Este tipo de step não requer configuração adicional. Deixe o config vazio ({"{}"}).
			</Alert>
		);
	}

	// Fallback: Editor JSON manual para tipos não mapeados
	return (
		<Alert 
			severity="warning"
			sx={{ 
				background: "linear-gradient(135deg, rgba(251, 191, 36, 0.1) 0%, rgba(217, 119, 6, 0.1) 100%)",
				border: "1px solid rgba(217, 119, 6, 0.2)",
				borderRadius: 1.5,
			}}
		>
			Tipo de step "{stepType}" não tem editor visual. Configure manualmente o JSON abaixo.
		</Alert>
	);
};
