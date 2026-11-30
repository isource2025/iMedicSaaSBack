/* =====================================================================
   Valorización de prácticas y medicamentos según convenio.

   dbo.fnValorizaPractica(@TP, @MOD, @IdPractica, @IdConvenio, @Matricula,
                          @Funcion, @Ambulatorio, @Internacion, @PorcentajeNorma)
     -> (Valor, Mensaje). Mensaje NULL = valorizó; si no, Valor NULL y Mensaje
        explica por qué. Una práctica sin unidades para la función pedida o no
        cubierta devuelve 0 sin mensaje: no es un error.
   dbo.spValorizaPractica: envoltorio con parámetros opcionales y OUTPUT.

   Instalar: node scripts/instalar_valorizacion_practicas.js --empresas=103
   Lotes separados por GO; volver a correrlo reemplaza las definiciones.
   ===================================================================== */

IF OBJECT_ID('dbo.spValorizaPractica', 'P') IS NOT NULL DROP PROCEDURE dbo.spValorizaPractica;
IF OBJECT_ID('dbo.fnValorizaPractica') IS NOT NULL DROP FUNCTION dbo.fnValorizaPractica;
IF OBJECT_ID('dbo.fnVP_ValorizaBase') IS NOT NULL DROP FUNCTION dbo.fnVP_ValorizaBase;
IF OBJECT_ID('dbo.fnVP_ReglaConvenio') IS NOT NULL DROP FUNCTION dbo.fnVP_ReglaConvenio;
IF OBJECT_ID('dbo.fnVP_ValoresConvenio') IS NOT NULL DROP FUNCTION dbo.fnVP_ValoresConvenio;
IF OBJECT_ID('dbo.fnVP_MultiplicadorNorma') IS NOT NULL DROP FUNCTION dbo.fnVP_MultiplicadorNorma;
GO

CREATE FUNCTION dbo.fnVP_MultiplicadorNorma (@PorcentajeNorma FLOAT)
RETURNS FLOAT
AS
BEGIN
    DECLARE @r FLOAT = ISNULL(@PorcentajeNorma, 0);

    IF @r >= 100 SET @r = @r - 100;

    RETURN CASE WHEN @r < 0 THEN 100 - ABS(@r) ELSE @r + 100 END;
END
GO

CREATE FUNCTION dbo.fnVP_ValoresConvenio
(
    @IdConvenio  INT,
    @Letra       CHAR(1),
    @Ambulatorio TINYINT,
    @Internacion TINYINT
)
RETURNS TABLE
AS
RETURN
    SELECT TOP (1)
           ValorGaleno = CAST(ISNULL(v.ValorGaleno, 0) AS FLOAT),
           ValorGastos = CAST(ISNULL(v.ValorGastos, 0) AS FLOAT)
    FROM   dbo.imClientesConvValores v
    WHERE  v.ValorConvenio = @IdConvenio
      AND  v.ValorLetra    = UPPER(@Letra)
      AND (   (@Ambulatorio = 1 AND v.Ambulatorio = 1)
           OR (@Internacion = 1 AND v.Internacion = 1)
           OR (v.Ambulatorio = 0 AND v.Internacion = 0) )
    ORDER BY CASE WHEN v.Ambulatorio = @Ambulatorio AND v.Internacion = @Internacion THEN 0
                  WHEN v.Ambulatorio = 0 AND v.Internacion = 0                     THEN 2
                  ELSE 1 END,
             v.Ambulatorio DESC,
             v.Internacion DESC;
GO

CREATE FUNCTION dbo.fnVP_ReglaConvenio
(
    @Modalidad  VARCHAR(2),
    @IdConvenio INT,
    @IdPractica INT,
    @Funcion    TINYINT,
    @FuncionAlt TINYINT
)
RETURNS TABLE
AS
RETURN
    SELECT TOP (1)
           r.Id,
           NoCubre   = CAST(CASE WHEN r.NoCubre <> 0 THEN 1 ELSE 0 END AS BIT),
           r.TipoValor,
           r.Valor
    FROM (
            SELECT n.Id, n.Desde, Hasta = n.Hasta,
                   Funcion = ISNULL(n.Funcion, 0), NoCubre = ISNULL(n.NoCubre, 0),
                   n.TipoValor, Valor = CAST(ISNULL(n.Valor, 0) AS FLOAT)
            FROM   dbo.imClientesConvNomenc n
            WHERE  @Modalidad = 'NO'
              AND  n.ValorConvenio = @IdConvenio
              AND  n.Desde <= @IdPractica
            UNION ALL
            SELECT m.Id, m.Desde, Hasta = ISNULL(m.Hasta, m.Desde),
                   Funcion = ISNULL(m.Funcion, 0), NoCubre = ISNULL(m.NoCubre, 0),
                   m.TipoValor, Valor = CAST(ISNULL(m.Valor, 0) AS FLOAT)
            FROM   dbo.imClientesConvModuladas m
            WHERE  @Modalidad = 'MO'
              AND  m.ValorConvenio = @IdConvenio
              AND  m.Desde <= @IdPractica
         ) r
    WHERE  r.Hasta >= @IdPractica
      AND (r.Funcion = @Funcion OR r.Funcion = @FuncionAlt)
    ORDER BY r.Hasta - r.Desde,
             r.Desde DESC,
             CASE WHEN r.Funcion = @Funcion THEN 0 ELSE 1 END,
             r.Id;
GO

CREATE FUNCTION dbo.fnVP_ValorizaBase
(
    @TP              VARCHAR(3),
    @MOD             VARCHAR(2),
    @IdPractica      INT,
    @IdConvenio      INT,
    @Matricula       INT,
    @Funcion         TINYINT,
    @Ambulatorio     TINYINT,
    @Internacion     TINYINT
)
RETURNS @Resultado TABLE (Valor DECIMAL(19,4) NULL, Mensaje VARCHAR(400) NULL)
AS
BEGIN
    DECLARE @Valor FLOAT = 0;

    /* ------------------------------------------------------------------
       Normalizacion de parametros
       ------------------------------------------------------------------ */
    SET @TP          = UPPER(LTRIM(RTRIM(ISNULL(@TP, ''))));
    SET @MOD         = UPPER(LTRIM(RTRIM(ISNULL(@MOD, ''))));
    SET @Funcion     = ISNULL(@Funcion, 0);
    SET @Ambulatorio = CASE WHEN @Ambulatorio <> 0 THEN 1 ELSE 0 END;
    SET @Internacion = CASE WHEN @Internacion <> 0 THEN 1 ELSE 0 END;
    IF @Ambulatorio = 0 AND @Internacion = 0
        SELECT @Ambulatorio = 1, @Internacion = 1;

    /* ------------------------------------------------------------------
       Convenio
       ------------------------------------------------------------------ */
    DECLARE @ConvExiste      BIT = 0,
            @ConvINOS        BIT = 0,     -- TipoValor <> 0: valores INOS del nomenclador
            @ConvCatProf     BIT = 0,     -- reconoce categoria del profesional
            @PrecioMed       FLOAT = 0,
            @AplicaPrecioMed CHAR(1) = '';

    SELECT @ConvExiste      = 1,
           @ConvINOS        = CASE WHEN ISNULL(c.TipoValor, 0)      <> 0 THEN 1 ELSE 0 END,
           @ConvCatProf     = CASE WHEN ISNULL(c.CatProfesional, 0) <> 0 THEN 1 ELSE 0 END,
           @PrecioMed       = CAST(ISNULL(c.PrecioMedicamentos, 0) AS FLOAT),
           @AplicaPrecioMed = UPPER(ISNULL(c.AplicaPrecioMed, ''))
    FROM   dbo.imClientesConvenios c
    WHERE  c.Codigo = @IdConvenio;

    IF @ConvExiste = 0
    BEGIN
        INSERT @Resultado VALUES (NULL, 'Convenio inexistente: ' + CAST(@IdConvenio AS VARCHAR(12)));
        RETURN;
    END

    /* ==================================================================
       MEDICAMENTOS  (TP = 'M' / 'MGE')
       ================================================================== */
    IF @TP IN ('M', 'MGE')
    BEGIN
        DECLARE @VadExiste BIT = 0, @VadUnitario FLOAT, @VadPrecio FLOAT, @VadGaleno FLOAT,
                @Generico VARCHAR(120);

        SELECT @VadExiste   = 1,
               @VadUnitario = ISNULL(v.Unitario, 0),
               @VadPrecio   = ISNULL(v.Precio, 0),
               @VadGaleno   = ISNULL(v.GALENO, 0),
               -- igual que DescriPrestacion('MG', troquel)
               @Generico    = RTRIM(ISNULL(v.Componentes, '')) + ' '
                            + RTRIM(ISNULL(v.Potencia, '')) + RTRIM(ISNULL(v.UnidadPotencia, ''))
        FROM   dbo.imVademecum v
        WHERE  v.Troquel = @IdPractica;

        IF @VadExiste = 0
        BEGIN
            INSERT @Resultado VALUES (NULL, 'Troquel inexistente en Vademecum: ' + CAST(@IdPractica AS VARCHAR(12)));
            RETURN;
        END

        -- precio base segun convenio: D = drogueria, F = farmacia, otro = unitario
        SET @Valor = CASE @AplicaPrecioMed WHEN 'D' THEN @VadGaleno
                                           WHEN 'F' THEN @VadPrecio
                                           ELSE @VadUnitario END;
        SET @Valor = @Valor + @Valor * @PrecioMed / 100;

        -- precio particular del convenio: primero por generico (MGE), luego por troquel
        DECLARE @VHay BIT = 0, @VTipo CHAR(1) = NULL, @VValor FLOAT;

        IF @TP = 'MGE'
            SELECT TOP (1) @VHay = 1, @VTipo = cv.TipoValor, @VValor = CAST(ISNULL(cv.Valor, 0) AS FLOAT)
            FROM   dbo.imClientesConvVadem cv
            WHERE  cv.ValorConvenio = @IdConvenio
              AND  cv.Descripcion   = @Generico
            ORDER BY cv.Troquel;

        IF @VHay = 0
            SELECT TOP (1) @VHay = 1, @VTipo = cv.TipoValor, @VValor = CAST(ISNULL(cv.Valor, 0) AS FLOAT)
            FROM   dbo.imClientesConvVadem cv
            WHERE  cv.Troquel       = @IdPractica
              AND  cv.ValorConvenio = @IdConvenio
            ORDER BY cv.Descripcion;

        -- '%' ajusta; '$' o blanco = importe fijo
        IF @VHay = 1
        BEGIN
            IF @VTipo = '%' SET @Valor = @Valor + @Valor * @VValor / 100;
            ELSE            SET @Valor = @VValor;
        END
    END

    /* ==================================================================
       OTROS SERVICIOS  (TP = 'G', MOD = 'SE')
       ================================================================== */
    ELSE IF @TP = 'G' AND @MOD = 'SE'
    BEGIN
        DECLARE @OtrExiste BIT = 0;

        SELECT @OtrExiste = 1, @Valor = ISNULL(o.Venta, 0)
        FROM   dbo.imOtrosServicios o
        WHERE  o.Valor = @IdPractica;

        IF @OtrExiste = 0
        BEGIN
            INSERT @Resultado VALUES (NULL, 'Servicio inexistente: ' + CAST(@IdPractica AS VARCHAR(12)));
            RETURN;
        END
    END

    /* ==================================================================
       PRACTICAS  (TP = 'G' / 'H', MOD = 'NO' / 'MO')
       ================================================================== */
    ELSE IF @TP IN ('G', 'H')
    BEGIN
        IF @MOD NOT IN ('NO', 'MO')
        BEGIN
            INSERT @Resultado VALUES (NULL, 'Modalidad ''' + @MOD + ''' no valida para TP ''' + @TP + '''');
            RETURN;
        END

        /* ---------- 1. Datos de la practica ---------- */
        DECLARE @PrExiste BIT = 0, @Letra CHAR(1), @Complejidad INT = 0,
                @EspU FLOAT, @EspV FLOAT, @EspF INT, @EspF2 INT,
                @A1U  FLOAT, @A1V  FLOAT, @A1F  INT,
                @A2U  FLOAT, @A2V  FLOAT, @A2F  INT,
                @AsU  FLOAT, @AsV  FLOAT, @AsF  INT,
                @GaU  FLOAT, @GaV  FLOAT, @GaF  INT;

        IF @MOD = 'NO'
            SELECT @PrExiste = 1, @Letra = n.Letra, @Complejidad = ISNULL(n.Complejidad, 0),
                   @EspU = ISNULL(n.EspUnidad, 0),   @EspV = ISNULL(n.EspValor, 0),   @EspF = n.EspFuncion,
                   @A1U  = ISNULL(n.Adte1Unidad, 0), @A1V  = ISNULL(n.Adte1Valor, 0), @A1F  = n.Adte1Funcion,
                   @A2U  = ISNULL(n.Adte2Unidad, 0), @A2V  = ISNULL(n.Adte2Valor, 0), @A2F  = n.Adte2Funcion,
                   @AsU  = ISNULL(n.AstaUnidad, 0),  @AsV  = ISNULL(n.AstaValor, 0),  @AsF  = n.AstaFuncion,
                   @GaU  = ISNULL(n.GastosUnidad, 0),@GaV  = ISNULL(n.GastosValor, 0),@GaF  = n.GastosFuncion
            FROM   dbo.imNomenclador n
            WHERE  n.IDPractica = @IdPractica;
        ELSE
            -- las moduladas no guardan la funcion: es fija por componente
            SELECT @PrExiste = 1, @Letra = m.Letra, @Complejidad = 0,
                   @EspU = ISNULL(m.EspUnidad, 0),   @EspV = ISNULL(m.EspValor, 0),   @EspF = 1, @EspF2 = 7,
                   @A1U  = ISNULL(m.Adte1Unidad, 0), @A1V  = ISNULL(m.Adte1Valor, 0), @A1F  = 2,
                   @A2U  = ISNULL(m.Adte2Unidad, 0), @A2V  = ISNULL(m.Adte2Valor, 0), @A2F  = 3,
                   @AsU  = ISNULL(m.AstaUnidad, 0),  @AsV  = ISNULL(m.AstaValor, 0),  @AsF  = 4,
                   @GaU  = ISNULL(m.GastosUnidad, 0),@GaV  = ISNULL(m.GastosValor, 0),@GaF  = 10
            FROM   dbo.imModuladas m
            WHERE  m.IDPractica = @IdPractica;

        IF @PrExiste = 0
        BEGIN
            INSERT @Resultado VALUES (NULL, 'Practica inexistente en '
                   + CASE @MOD WHEN 'NO' THEN 'Nomenclador' ELSE 'Moduladas' END
                   + ': ' + CAST(@IdPractica AS VARCHAR(12)));
            RETURN;
        END

        /* ---------- 2. Componente a valorizar ---------- */
        DECLARE @Uni FLOAT = 0, @Val FLOAT = 0, @EsGasto BIT = 0, @EsAnestesista BIT = 0;

        IF @TP = 'G'
            SELECT @Uni = @GaU, @Val = @GaV, @EsGasto = 1;
        ELSE IF @EspU <> 0 AND (@Funcion = @EspF OR @Funcion = @EspF2)
            SELECT @Uni = @EspU, @Val = @EspV;
        ELSE IF @A1U <> 0 AND @Funcion = @A1F
            SELECT @Uni = @A1U, @Val = @A1V;
        ELSE IF @A2U <> 0 AND @Funcion = @A2F
            SELECT @Uni = @A2U, @Val = @A2V;
        ELSE IF @AsU <> 0 AND @Funcion = @AsF
            SELECT @Uni = @AsU, @Val = @AsV, @EsAnestesista = 1;
        ELSE IF @GaU <> 0 AND @Funcion = @GaF
            SELECT @Uni = @GaU, @Val = @GaV, @EsGasto = 1;

        /* ---------- 3. Regla particular del convenio ---------- */
        -- (los convenios INOS no usan reglas por practica, solo complejidad)
        -- Una regla fija ('$' o No cubre) se aplica aunque la practica no tenga unidades
        -- para el componente y aunque la letra no tenga valores en el convenio.
        DECLARE @HayRegla BIT = 0, @RNoCubre BIT = 0, @RTipo CHAR(1), @RValor FLOAT, @ReglaFija BIT = 0;

        -- H: la funcion tiene que existir en la practica (tenga o no unidades); si no, vale 0
        IF @TP = 'H' AND ISNULL(CASE WHEN @Funcion IN (@EspF, @EspF2, @A1F, @A2F, @AsF, @GaF) THEN 1 END, 0) = 0
        BEGIN
            INSERT @Resultado VALUES (0, NULL);
            RETURN;
        END

        IF @ConvINOS = 0
        BEGIN
            -- G busca la regla de gastos = funcion 0
            SELECT @HayRegla = 1, @RNoCubre = r.NoCubre, @RTipo = r.TipoValor, @RValor = r.Valor
            FROM   dbo.fnVP_ReglaConvenio(@MOD, @IdConvenio, @IdPractica,
                                          CASE WHEN @TP = 'G' THEN 0 ELSE @Funcion END, NULL) r;

            IF @HayRegla = 1 AND (@RNoCubre = 1 OR ISNULL(@RTipo, '') <> '%')
                SET @ReglaFija = 1;
        END

        -- sin regla fija y sin unidades para esa funcion: vale 0 (no es error)
        IF @ReglaFija = 0 AND @Uni = 0
        BEGIN
            INSERT @Resultado VALUES (0, NULL);
            RETURN;
        END

        /* ---------- 3b. Complejidad (solo anestesista de nomenclada) ---------- */
        DECLARE @CxExiste BIT = 0, @CxNoCubre BIT, @CxTipo CHAR(1), @CxValor FLOAT;

        IF @EsAnestesista = 1 AND @Complejidad <> 0
            SELECT TOP (1)
                   @CxExiste  = 1,
                   @CxNoCubre = CASE WHEN cx.NoCubre <> 0 THEN 1 ELSE 0 END,
                   @CxTipo    = cx.TipoValor,
                   @CxValor   = CAST(ISNULL(cx.Valor, 0) AS FLOAT)
            FROM   dbo.imClientesConvComplejidad cx
            WHERE  cx.ValorConvenio = @IdConvenio
              AND  cx.Complejidad   = @Complejidad
              AND (   (@Ambulatorio = 1 AND cx.Ambulatorio = 1)
                   OR (@Internacion = 1 AND cx.Internacion = 1)
                   OR (cx.Ambulatorio = 0 AND cx.Internacion = 0) )
            ORDER BY CASE WHEN cx.Ambulatorio = @Ambulatorio AND cx.Internacion = @Internacion THEN 0
                          WHEN cx.Ambulatorio = 0 AND cx.Internacion = 0                       THEN 2
                          ELSE 1 END,
                     cx.NoCubre, cx.TipoValor;

        /* ---------- 4. Valor base y regla aplicable ---------- */
        DECLARE @Base FLOAT = 0, @ValorGaleno FLOAT = 0, @ValorGastos FLOAT = 0;

        IF @ConvINOS = 1
        BEGIN
            -- valores INOS: el valor viene del nomenclador / modulada
            SET @Base = @Val;

            IF @CxExiste = 1
                SELECT @HayRegla = 1, @RNoCubre = @CxNoCubre, @RTipo = @CxTipo, @RValor = @CxValor;
        END
        ELSE
        BEGIN
            IF @HayRegla = 0 AND @CxExiste = 1
                SELECT @HayRegla = 1, @RNoCubre = @CxNoCubre, @RTipo = @CxTipo, @RValor = @CxValor,
                       @ReglaFija = CASE WHEN @CxNoCubre = 1 OR ISNULL(@CxTipo, '') <> '%' THEN 1 ELSE 0 END;

            -- los valores de la letra solo hacen falta si el calculo usa la base (clasico o '%')
            IF @ReglaFija = 0
            BEGIN
                DECLARE @VcExiste BIT = 0;

                SELECT @VcExiste = 1, @ValorGaleno = vc.ValorGaleno, @ValorGastos = vc.ValorGastos
                FROM   dbo.fnVP_ValoresConvenio(@IdConvenio, @Letra, @Ambulatorio, @Internacion) vc;

                IF @VcExiste = 0
                BEGIN
                    INSERT @Resultado VALUES (NULL, 'Sin valores en el convenio ' + CAST(@IdConvenio AS VARCHAR(12))
                           + ' para la letra ''' + ISNULL(UPPER(@Letra), '') + ''''
                           + ' (Ambulatorio=' + CAST(@Ambulatorio AS VARCHAR(1))
                           + ', Internacion=' + CAST(@Internacion AS VARCHAR(1)) + ')');
                    RETURN;
                END

                SET @Base = @Uni * CASE WHEN @EsGasto = 1 THEN @ValorGastos ELSE @ValorGaleno END;
            END
        END

        /* ---------- 5. Aplicar regla ---------- */
        -- TipoValor: '%' = porcentaje sobre la base; cualquier otro valor (incluso blanco) = '$' importe fijo
        IF @HayRegla = 0
            SET @Valor = @Base;
        ELSE IF @RNoCubre = 1
            SET @Valor = 0;
        ELSE IF @RTipo = '%'
            SET @Valor = @Base + @Base * @RValor / 100;
        ELSE
            SET @Valor = @RValor;

        /* ---------- 6. Categoria del profesional (H) ---------- */
        IF @TP = 'H' AND @RNoCubre = 0 AND @ConvCatProf = 1 AND ISNULL(@Matricula, 0) <> 0
        BEGIN
            DECLARE @PerExiste BIT = 0, @PerCategoria INT = 0;

            SELECT @PerExiste = 1, @PerCategoria = ISNULL(p.ValorCategoria, 0)
            FROM   dbo.imPersonal p
            WHERE  p.Matricula = @Matricula;

            IF @PerExiste = 0
            BEGIN
                INSERT @Resultado VALUES (NULL, 'Profesional inexistente, matricula: ' + CAST(@Matricula AS VARCHAR(12)));
                RETURN;
            END

            IF @PerCategoria <> 0
            BEGIN
                DECLARE @CatTipo CHAR(1) = NULL, @CatValor FLOAT, @CatHay BIT = 0;

                SELECT TOP (1) @CatHay = 1, @CatTipo = cc.TipoValor, @CatValor = CAST(ISNULL(cc.Valor, 0) AS FLOAT)
                FROM   dbo.imClientesConvCateg cc
                WHERE  cc.ValorConvenio  = @IdConvenio
                  AND  cc.ValorCategoria = @PerCategoria
                  AND  ISNULL(cc.Funcion, 0) = @Funcion
                  AND  cc.Desde <= @IdPractica
                  AND  ISNULL(cc.Hasta, cc.Desde) >= @IdPractica
                ORDER BY ISNULL(cc.Hasta, cc.Desde) - cc.Desde, cc.Desde DESC, cc.Id;

                IF @CatHay = 1
                BEGIN
                    IF @CatTipo = '%' SET @Valor = @Valor + @Valor * @CatValor / 100;
                    ELSE              SET @Valor = @CatValor;               -- '$' o blanco: valor total (desde 23/04/2018)
                END
                ELSE
                    SELECT @Valor = @Valor + @Valor * ISNULL(cat.Porcentaje, 0) / 100
                    FROM   dbo.imCategorias cat
                    WHERE  cat.Valor = @PerCategoria;
            END
        END

    END

    ELSE
    BEGIN
        INSERT @Resultado VALUES (NULL, 'Tipo de prestacion no valido: ''' + @TP + '''');
        RETURN;
    END

    INSERT @Resultado VALUES (@Valor, NULL);
    RETURN;
END
GO

CREATE FUNCTION dbo.fnValorizaPractica
(
    @TP              VARCHAR(3),
    @MOD             VARCHAR(2),
    @IdPractica      INT,
    @IdConvenio      INT,
    @Matricula       INT,
    @Funcion         TINYINT,
    @Ambulatorio     TINYINT,
    @Internacion     TINYINT,
    @PorcentajeNorma FLOAT
)
RETURNS @Resultado TABLE (Valor DECIMAL(19,4) NULL, Mensaje VARCHAR(400) NULL)
AS
BEGIN
    DECLARE @Valor FLOAT, @Mensaje VARCHAR(400),
            @Gastos FLOAT = 0, @MensajeG VARCHAR(400);

    SET @TP = UPPER(LTRIM(RTRIM(ISNULL(@TP, ''))));

    -- honorarios (o la prestacion pedida si no es Y)
    SELECT @Valor = b.Valor, @Mensaje = b.Mensaje
    FROM   dbo.fnVP_ValorizaBase(CASE WHEN @TP = 'Y' THEN 'H' ELSE @TP END,
                                 @MOD, @IdPractica, @IdConvenio, @Matricula,
                                 @Funcion, @Ambulatorio, @Internacion) b;

    -- Y: mas los gastos, solo para el especialista
    IF @Mensaje IS NULL AND @TP = 'Y' AND ISNULL(@Funcion, 0) IN (1, 7)
    BEGIN
        SELECT @Gastos = b.Valor, @MensajeG = b.Mensaje
        FROM   dbo.fnVP_ValorizaBase('G', @MOD, @IdPractica, @IdConvenio, @Matricula,
                                     @Funcion, @Ambulatorio, @Internacion) b;

        IF @MensajeG IS NOT NULL
            SET @Mensaje = 'Gastos: ' + @MensajeG;
        ELSE
            SET @Valor = @Valor + @Gastos;
    END

    IF @Mensaje IS NOT NULL
    BEGIN
        INSERT @Resultado VALUES (NULL, @Mensaje);
        RETURN;
    END

    -- normas (solo porcentajes positivos, como el original)
    IF @PorcentajeNorma > 0
        SET @Valor = @Valor * dbo.fnVP_MultiplicadorNorma(@PorcentajeNorma) / 100;

    INSERT @Resultado VALUES (ROUND(@Valor, 4), NULL);
    RETURN;
END
GO

CREATE PROCEDURE dbo.spValorizaPractica
    @TP              VARCHAR(3),
    @MOD             VARCHAR(2),
    @IdPractica      INT,
    @IdConvenio      INT,
    @Matricula       INT           = NULL,
    @Funcion         TINYINT       = 0,
    @Ambulatorio     TINYINT       = 0,
    @Internacion     TINYINT       = 0,
    @PorcentajeNorma FLOAT         = 0,
    @Valor           DECIMAL(19,4) = NULL OUTPUT,
    @Mensaje         VARCHAR(400)  = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;

    SELECT @Valor = f.Valor, @Mensaje = f.Mensaje
    FROM   dbo.fnValorizaPractica(@TP, @MOD, @IdPractica, @IdConvenio, @Matricula,
                                  @Funcion, @Ambulatorio, @Internacion, @PorcentajeNorma) f;

    SELECT Valor = @Valor, Mensaje = @Mensaje;

    RETURN CASE WHEN @Mensaje IS NULL THEN 0 ELSE 1 END;
END
GO
